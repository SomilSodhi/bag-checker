/* ============================================================================
   db.js — the whole backend for the School Register (Firebase Auth + Firestore)
   ----------------------------------------------------------------------------
   This file is the ONLY place that talks to Firebase. The page (look1.html /
   index.html) never imports the SDK, never sees a collection name, and never
   checks a role: it asks this file for data and asks this file to save things.

   Loaded as a normal script so the page still opens by double-click:
       <script src="./db.js"></script>
   Firebase itself (v10 modular) is pulled in from the CDN on first use, so a
   page opened with no internet still loads — it just reports "not connected".

   WHAT IS IN HERE
     1. firebaseConfig ............ paste your project config here (only place)
     2. helpers ................... ID -> e-mail mapping, document ids, mapping
                                    Firestore documents to the shapes the UI uses
     3. auth ...................... sign in (staff + parent), sign out, profile
     4. reads ..................... loadScope(): everything this user may see
     5. writes .................... bag checks, roll call, period checks,
                                    students, staff accounts, admin reset/export
     6. a tiny in-memory cache .... the UI reads this synchronously; Firestore
                                    is the source of truth. Nothing is written to
                                    localStorage except the theme (the UI owns it).
   ========================================================================== */
(function (global) {
  "use strict";

  /* --------------------------------------------------------------------------
     1. FIREBASE CONFIG — PASTE YOURS HERE (the only place it appears)
     Firebase Console -> Project settings (gear) -> Your apps -> Web app ->
     "SDK setup and configuration" -> Config.  Copy the object, keep the quotes.
     -------------------------------------------------------------------------- */
  /* ---- which project is this page talking to? ---------------------------
     "demo"   -> the sample project (fake students, safe to reset, public)
     "school" -> the real project, when it exists

     Moving to the real database later is meant to be ONE WORD: paste the real
     project's config into schoolConfig, change USE to "school", upload this
     file. Collections, document ids, rules and the page stay identical, so the
     only thing that changes is which set of rows you are looking at. */
  var USE = "demo";

  var demoConfig = {
    apiKey: "AIzaSyC0fHIw__gbRuu2W5PuHYzbURSlNFSfNA4",
    authDomain: "kbdav-bag-checker.firebaseapp.com",
    projectId: "kbdav-bag-checker",
    storageBucket: "kbdav-bag-checker.firebasestorage.app",
    messagingSenderId: "503580682638",
    appId: "1:503580682638:web:6b285cd179a825bf371cdf"
  };

  var schoolConfig = {
    apiKey: "PASTE_YOUR_SCHOOL_API_KEY",
    authDomain: "PASTE_YOUR_SCHOOL_PROJECT.firebaseapp.com",
    projectId: "PASTE_YOUR_SCHOOL_PROJECT_ID",
    storageBucket: "PASTE_YOUR_SCHOOL_PROJECT.firebasestorage.app",
    messagingSenderId: "PASTE_YOUR_SCHOOL_SENDER_ID",
    appId: "PASTE_YOUR_SCHOOL_APP_ID"
  };

  var firebaseConfig = (USE === "school" && String(schoolConfig.apiKey).indexOf("PASTE_") !== 0)
    ? schoolConfig : demoConfig;

  var SDK_VERSION = "10.12.5";                  // Firebase v10 modular
  var DEMO_DOMAIN = "demo.kbdav.local";         // demo logins live on this fake domain
  var LOOKBACK_DAYS = 8;                        // how much history the UI reads

  /* --------------------------------------------------------------------------
     2. HELPERS (pure — no Firebase, no DOM)
     -------------------------------------------------------------------------- */

  /* T01 -> t01@demo.kbdav.local ; ADM -> adm@demo.kbdav.local */
  function emailForStaffId(id) {
    return String(id == null ? "" : id).trim().toLowerCase() + "@" + DEMO_DOMAIN;
  }

  /* 10004 -> 10004@demo.kbdav.local */
  function emailForAdmission(adm) {
    return String(adm == null ? "" : adm).trim() + "@" + DEMO_DOMAIN;
  }

  /* {date}_{admissionNo} — the id used by both attendance and bagChecks */
  function recordId(date, adm) {
    return String(date) + "_" + String(adm);
  }

  /* "VIA" -> { cls: "VI", section: "A" } ; "VIIIFUN" -> { cls: "VIII", section: "FUN" } */
  function splitSection(code) {
    var m = /^(XII|XI|X|IX|VIII|VII|VI)([A-Z]+)$/.exec(String(code || "").toUpperCase());
    if (!m) return { cls: "", section: "" };
    return { cls: m[1], section: m[2] };
  }

  function joinSection(cls, section) {
    return String(cls || "") + String(section || "");
  }

  /* --------------------------------------------------------------------------
     THE SCHOOL'S DAY IS IST (UTC+5:30) AND COMES FROM THE SERVER CLOCK.
     firestore.rules computes "today" as request.time + 330 minutes, so the
     document id written here has to use the same day. Using the device's own
     date would file a roll call under yesterday's id for the five and a half
     hours after midnight IST - and the rules would refuse it as "not today".
     -------------------------------------------------------------------------- */
  var IST_OFFSET_MS = 330 * 60 * 1000;
  var clockOffsetMs = 0;                 /* serverNow - deviceNow, set by syncClock() */
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function istDateStr(ms) {
    var t = new Date(ms + IST_OFFSET_MS);
    return t.getUTCFullYear() + "-" + pad2(t.getUTCMonth() + 1) + "-" + pad2(t.getUTCDate());
  }
  function todayStr() { return istDateStr(Date.now() + clockOffsetMs); }
  function daysAgoStr(n) { return istDateStr(Date.now() + clockOffsetMs - n * 86400000); }

  function limitForClass(cls) {
    var LIMITS = { I: 2.2, II: 2.2, III: 2.5, IV: 2.5, V: 2.5, VI: 3.0, VII: 3.0,
                   VIII: 4.0, IX: 4.5, X: 4.5, XI: 5.0, XII: 5.0 };
    return LIMITS[cls] != null ? LIMITS[cls] : 4.5;
  }

  function verdictFor(kg, limit) {
    /* same arithmetic as firestore.rules, so a verdict cannot be refused */
    var pct = Number(kg) / Number(limit);
    if (pct > 1) return "over";
    if (pct >= 0.85) return "near";
    return "safe";
  }

  /* students/{admissionNo}  ->  the row the tables want */
  function studentRow(id, d) {
    d = d || {};
    var cls = d["class"] || "";
    var section = d.section || "";
    return {
      adm: String(id),
      name: d.name || "",
      sec: joinSection(cls, section),
      cls: cls,
      roll: d.roll != null ? d.roll : 0,
      limitKg: d.limitKg != null ? d.limitKg : limitForClass(cls),
      father: d.fatherName || "",
      mother: d.motherName || "",
      phone: d.phone || ""
    };
  }

  /* the row -> students/{admissionNo} */
  function studentDoc(row) {
    var cls = row.cls || splitSection(row.sec).cls;
    var section = row.sec ? row.sec.slice(cls.length) : splitSection(row.sec).section;
    return {
      name: String(row.name || "").trim(),
      "class": cls,
      section: section,
      roll: Number(row.roll) || 0,
      limitKg: Number(row.limitKg) || limitForClass(cls),
      fatherName: row.father || row.fatherName || "",
      motherName: row.mother || row.motherName || "",
      phone: row.phone || ""
    };
  }

  /* users/{uid} -> the profile the UI holds */
  function userProfile(uid, d) {
    d = d || {};
    var cls = d.classSection ? splitSection(d.classSection).cls : "";
    return {
      uid: uid,
      role: d.role || "teacher",
      id: d.id || "",
      name: d.name || "",
      classSection: d.classSection || "",
      sec: d.classSection || "",
      cls: cls,
      admissionNo: d.admissionNo || ""
    };
  }

  /* bagChecks/{date_adm} -> the row the history/parent screens use.
     name / section / roll are not stored on the check: they are joined from
     the students cache so the collection stays exactly as specified. */
  function checkRow(id, d, students, users) {
    d = d || {};
    var st = (students || []).filter(function (s) { return s.adm === String(d.admissionNo); })[0] || {};
    var limit = d.limitKg != null ? d.limitKg : (st.limitKg || limitForClass(st.cls));
    var kg = d.weightKg != null ? d.weightKg : 0;
    return {
      id: id,
      adm: String(d.admissionNo || st.adm || ""),
      name: st.name || "",
      sec: st.sec || "",
      cls: st.cls || "",
      roll: st.roll || 0,
      bagKg: kg,
      limitKg: limit,
      pct: limit ? (kg / limit) * 100 : 0,
      status: d.verdict || verdictFor(kg, limit),
      date: d.date || "",
      at: d.date ? d.date + "T08:10" : "",
      by: d.checkedByName || userName(users, d.checkedBy),
      byId: d.checkedById || "",
      byUid: d.checkedBy || ""
    };
  }

  function userName(users, uid) {
    if (!uid) return "";
    for (var i = 0; i < (users || []).length; i++) {
      if (users[i].uid === uid || users[i].id === uid) return users[i].name || users[i].id || "";
    }
    return "";                                  /* never show a raw uid in the UI */
  }

  /* attendance/{date_adm} -> the flat records the UI counts with.
     One document holds the morning mark plus every period check. */
  function attendanceRows(id, d, students) {
    d = d || {};
    var st = (students || []).filter(function (s) { return s.adm === String(d.admissionNo); })[0] || {};
    var base = { id: id, adm: String(d.admissionNo || ""), sec: st.sec || "", cls: st.cls || "", date: d.date || "" };
    var rows = [];
    if (d.morning != null) {
      rows.push(Object.assign({}, base, {
        kind: "morning",
        present: !!d.morning,
        by: d.markedByName || "",
        byId: d.markedById || "",
        at: d.markedAt || ""
      }));
    }
    var pc = d.periodChecks || {};
    Object.keys(pc).forEach(function (period) {
      var p = pc[period] || {};
      rows.push(Object.assign({}, base, {
        kind: "period",
        period: period,
        subject: p.subject || ("Period " + period),
        inRoom: !!p.inRoom,
        reason: p.reason || "",
        by: p.byName || d.markedByName || "",
        byId: p.byId || d.markedById || "",
        at: p.at || ""
      }));
    });
    return rows;
  }

  /* --------------------------------------------------------------------------
     3. CACHE + EVENTS — the UI reads this; Firestore fills it
     -------------------------------------------------------------------------- */
  var cache = { students: [], users: [], checks: [], attendance: [] };
  var listeners = {};
  var profile = null;                 // users/{uid} of whoever is signed in
  var mode = "starting";              // starting | unconfigured | offline | live
  var lastError = null;

  function on(evt, fn) {
    (listeners[evt] = listeners[evt] || []).push(fn);
    return function () { off(evt, fn); };
  }
  function off(evt, fn) {
    var l = listeners[evt] || [];
    var i = l.indexOf(fn);
    if (i >= 0) l.splice(i, 1);
  }
  function emit(evt) {
    (listeners[evt] || []).forEach(function (fn) { try { fn(); } catch (e) { console.error(e); } });
  }

  /* --------------------------------------------------------------------------
     4. FIREBASE BOOTSTRAP
     -------------------------------------------------------------------------- */
  var fb = null;          // { initializeApp, getAuth, ... } — filled on first use
  var app = null, auth = null, sdb = null;

  function isConfigured() {
    return !!(firebaseConfig.apiKey && firebaseConfig.apiKey.indexOf("PASTE_") !== 0 &&
              firebaseConfig.projectId && firebaseConfig.projectId.indexOf("PASTE_") !== 0);
  }

  function loadSdk() {
    var base = "https://www.gstatic.com/firebasejs/" + SDK_VERSION + "/";
    return Promise.all([
      import(base + "firebase-app.js"),
      import(base + "firebase-auth.js"),
      import(base + "firebase-firestore.js")
    ]).then(function (mods) {
      fb = Object.assign({}, mods[0], mods[1], mods[2]);
      return fb;
    });
  }

  function init() {
    if (!isConfigured()) {
      mode = "unconfigured";
      emit("ready");
      return Promise.resolve({ mode: mode });
    }
    return loadSdk().then(function (F) {
      app = F.initializeApp(firebaseConfig);
      auth = F.getAuth(app);
      sdb = F.getFirestore(app);
      mode = "live";
      F.onAuthStateChanged(auth, function (user) {
        if (!user) {
          profile = null;
          clearCache();
          emit("auth", null);
          return;
        }
        loadProfile(user.uid).then(function (p) {
          profile = p;
          if (p) return loadScope(p);
          return null;
        }).then(function () {
          emit("auth", profile);
          emit("data");
        }).catch(function (e) {
          lastError = e;
          emit("auth", profile);
        });
      });
      emit("ready");
      return { mode: mode };
    }).catch(function (e) {
      mode = "offline";
      lastError = e;
      emit("ready");
      return { mode: mode, error: String(e) };
    });
  }

  function clearCache() {
    cache.students = []; cache.users = []; cache.checks = []; cache.attendance = [];
  }

  /* --------------------------------------------------------------------------
     5. AUTH
     -------------------------------------------------------------------------- */
  function requireLive() {
    if (mode !== "live") {
      var err = new Error(mode === "unconfigured" ? "Firebase is not configured yet (see db.js)."
                                                 : "Firebase could not be reached.");
      err.code = "db/" + mode;
      throw err;
    }
  }

  function loadProfile(uid) {
    return fb.getDoc(fb.doc(sdb, "users", uid)).then(function (snap) {
      if (!snap.exists()) return null;
      return userProfile(uid, snap.data());
    });
  }

  /* staff: teacher ID or admin code (T01, ADM, G01 …) + password */
  function loginStaff(id, password) {
    requireLive();
    var email = emailForStaffId(id);
    return fb.signInWithEmailAndPassword(auth, email, password).then(function (cred) {
      return loadProfile(cred.user.uid).then(function (p) {
        if (!p) throw new Error("no-profile");        // Auth account with no users/{uid} document
        profile = p;
        return loadScope(p).then(function () { emit("data"); return p; });
      });
    });
  }

  /* parent: admission number + password (demo accounts use the number as password) */
  function loginParent(adm, password) {
    requireLive();
    var email = emailForAdmission(adm);
    return fb.signInWithEmailAndPassword(auth, email, password).then(function (cred) {
      return loadProfile(cred.user.uid).then(function (p) {
        if (!p) throw new Error("no-profile");
        if (p.role !== "parent") throw new Error("not-parent");
        if (!p.admissionNo) p.admissionNo = String(adm);
        profile = p;
        return loadScope(p).then(function () { emit("data"); return p; });
      });
    });
  }

  function logout() {
    if (mode !== "live") { profile = null; clearCache(); emit("auth", null); return Promise.resolve(); }
    return fb.signOut(auth).then(function () {
      profile = null; clearCache();
      emit("auth", null);
    });
  }

  function session() {
    if (!profile) return null;
    if (profile.role === "parent") return profile;
    return profile;
  }

  /* --------------------------------------------------------------------------
     6. READS — exactly what this role is allowed to see
     -------------------------------------------------------------------------- */
  function loadScope(p) {
    if (mode !== "live" || !p) return Promise.resolve();
    var since = daysAgoStr(LOOKBACK_DAYS);
    var reads = [];               /* parents fetch their own rows, staff fetch by date */

    if (p.role === "parent") {
      /* a parent reads only their own child's records (enforced again in the rules) */
      reads.push(fb.getDoc(fb.doc(sdb, "students", String(p.admissionNo))).then(function (snap) {
        cache.students = snap.exists() ? [studentRow(snap.id, snap.data())] : [];
      }));
      reads.push(fb.getDocs(fb.query(fb.collection(sdb, "bagChecks"),
        fb.where("admissionNo", "==", String(p.admissionNo)))).then(function (qs) {
          cache.checks = qs.docs.map(function (d) { return checkRow(d.id, d.data(), cache.students, cache.users); });
        }));
      reads.push(fb.getDocs(fb.query(fb.collection(sdb, "attendance"),
        fb.where("admissionNo", "==", String(p.admissionNo)))).then(function (qs) {
          cache.attendance = [];
          qs.docs.forEach(function (d) {
            cache.attendance = cache.attendance.concat(attendanceRows(d.id, d.data(), cache.students));
          });
        }));
      cache.users = [];
      return Promise.all(reads).then(function () { emit("data"); });
    }

    /* staff: the whole register's students is fine for admin/games; a class teacher
       only asks for their own class + section (the rules would refuse anything else) */
    /* one range filter only, so Firestore never asks for a composite index.
       A class teacher's screen already narrows to their own section. */
    reads.push(fb.getDocs(fb.collection(sdb, "students")).then(function (qs) {
      cache.students = qs.docs.map(function (d) { return studentRow(d.id, d.data()); });
    }));
    reads.push(fb.getDocs(fb.collection(sdb, "users")).then(function (qs) {
      cache.users = qs.docs.map(function (d) { return userProfile(d.id, d.data()); });
    }));
    reads.push(fb.getDocs(fb.query(fb.collection(sdb, "bagChecks"),
      fb.where("date", ">=", since))).then(function (qs) {
        cache.checks = qs.docs.map(function (d) { return checkRow(d.id, d.data(), cache.students, cache.users); });
      }));
    reads.push(fb.getDocs(fb.query(fb.collection(sdb, "attendance"),
      fb.where("date", ">=", since))).then(function (qs) {
        cache.attendance = [];
        qs.docs.forEach(function (d) {
          cache.attendance = cache.attendance.concat(attendanceRows(d.id, d.data(), cache.students));
        });
      }));

    return Promise.all(reads).then(function () {
      /* checks read before students have no names yet: join once more */
      cache.checks = cache.checks.map(function (c) {
        var st = cache.students.filter(function (s) { return s.adm === c.adm; })[0];
        if (!st || c.name) return c;
        c.name = st.name; c.sec = st.sec; c.cls = st.cls; c.roll = st.roll;
        return c;
      });
      emit("data");
    });
  }

  function reload() { return profile ? loadScope(profile) : Promise.resolve(); }

  /* --------------------------------------------------------------------------
     7. WRITES
     -------------------------------------------------------------------------- */
  function whoami() { return profile ? profile.uid : ""; }

  /* bagChecks/{date}_{adm} */
  function saveBagCheck(rec) {
    requireLive();
    var date = rec.date || todayStr();
    var id = recordId(date, rec.adm);
    var doc = {
      date: date,
      admissionNo: String(rec.adm),
      weightKg: Number(rec.bagKg),
      limitKg: Number(rec.limitKg),
      verdict: rec.status || verdictFor(Number(rec.bagKg), Number(rec.limitKg)),
      checkedBy: whoami(),                                  /* the uid: the rules check this */
      checkedById: profile ? String(profile.id || "") : "",  /* T01 / ADM: what the screens show */
      checkedByName: profile ? String(profile.name || "") : ""
    };
    return fb.setDoc(fb.doc(sdb, "bagChecks", id), doc).then(function () {
      cache.checks = cache.checks.filter(function (c) { return !(c.adm === String(rec.adm) && c.date === date); });
      cache.checks.unshift(checkRow(id, doc, cache.students, cache.users));
      emit("data");
      return doc;
    });
  }

  /* attendance/{date}_{adm} — morning mark, period checks kept */
  function saveRollCall(sec, marks, byName) {
    requireLive();
    var date = todayStr();
    var at = new Date().toTimeString().slice(0, 5);
    var jobs = Object.keys(marks).map(function (adm) {
      var id = recordId(date, adm);
      return fb.setDoc(fb.doc(sdb, "attendance", id),
        { date: date, admissionNo: String(adm), morning: !!marks[adm], markedBy: whoami(),
          markedById: profile ? String(profile.id || "") : "", markedAt: at, markedByName: byName || "" },
        { merge: true });
    });
    return Promise.all(jobs).then(function () { return reload(); });
  }

  /* periodChecks.{period} inside the same attendance document */
  function savePeriodCheck(sec, period, subject, marks, byName) {
    requireLive();
    var date = todayStr();
    var at = new Date().toTimeString().slice(0, 5);
    var jobs = marks.map(function (m) {
      var id = recordId(date, m.adm);
      var patch = {};
      patch["periodChecks." + period] = {
        inRoom: !!m.inRoom,
        reason: m.inRoom ? "" : (m.reason || "Not known"),
        subject: subject || ("Period " + period),
        by: whoami(),                                   /* uid, for the rules */
        byId: profile ? String(profile.id || "") : "",   /* T01 */
        byName: byName || "",
        at: at
      };
      return fb.updateDoc(fb.doc(sdb, "attendance", id), patch).catch(function () {
        /* No morning document yet: create one that carries ONLY the period
           check. The rules pin a non-class-teacher's create to exactly these
           three fields, so `morning`/`markedBy` must not be invented here -
           the class teacher's roll call is theirs to write, not ours. */
        var doc = { date: date, admissionNo: String(m.adm), periodChecks: {} };
        doc.periodChecks[period] = patch["periodChecks." + period];
        return fb.setDoc(fb.doc(sdb, "attendance", id), doc, { merge: true });
      });
    });
    return Promise.all(jobs).then(function () { return reload(); });
  }

  /* students/{admissionNo} — admin only (also enforced by the rules) */
  function addStudent(row) {
    requireLive();
    var doc = studentDoc(row);
    return fb.setDoc(fb.doc(sdb, "students", String(row.adm)), doc).then(function () {
      cache.students = cache.students.filter(function (s) { return s.adm !== String(row.adm); });
      cache.students.push(studentRow(String(row.adm), doc));
      emit("data");
      return doc;
    });
  }

  function removeStudent(adm) {
    requireLive();
    return fb.deleteDoc(fb.doc(sdb, "students", String(adm))).then(function () {
      cache.students = cache.students.filter(function (s) { return s.adm !== String(adm); });
      emit("data");
    });
  }

  /* Creating a staff account: the Auth user is made on a SECOND app instance, so
     the admin who is signed in stays signed in. Then users/{uid} is written. */
  function addStaff(account) {
    requireLive();
    var email = emailForStaffId(account.id);
    var second = fb.initializeApp(firebaseConfig, "provision-" + Date.now());
    var secondAuth = fb.getAuth(second);
    return fb.createUserWithEmailAndPassword(secondAuth, email, account.pw).then(function (cred) {
      var uid = cred.user.uid;
      return fb.signOut(secondAuth).then(function () {
        return fb.setDoc(fb.doc(sdb, "users", uid), {
          role: account.role || "teacher",
          id: String(account.id).toUpperCase(),
          name: account.name || "",
          classSection: account.cls || "",
          admissionNo: account.admissionNo || ""
        });
      }).then(function () {
        return fb.deleteApp(second);
      }).then(function () {
        return reload();
      });
    }).catch(function (e) {
      try { fb.deleteApp(second); } catch (_e) {}
      throw e;
    });
  }

  function removeStaff(uid) {
    requireLive();
    /* the Auth account itself can only be deleted with the Admin SDK / console;
       removing users/{uid} is enough to stop the app letting them in. */
    return fb.deleteDoc(fb.doc(sdb, "users", uid)).then(function () { return reload(); });
  }

  function findUserById(id) {
    return cache.users.filter(function (u) { return String(u.id).toUpperCase() === String(id).toUpperCase(); })[0] || null;
  }

  /* admin only: replace the whole register with a given set of rows */
  function replaceAll(payload) {
    requireLive();
    var jobs = [];
    (payload.students || []).forEach(function (row) {
      jobs.push(fb.setDoc(fb.doc(sdb, "students", String(row.adm)), studentDoc(row)));
    });
    (payload.checks || []).forEach(function (c) {
      jobs.push(fb.setDoc(fb.doc(sdb, "bagChecks", recordId(c.date, c.adm)), {
        date: c.date, admissionNo: String(c.adm), weightKg: Number(c.bagKg),
        limitKg: Number(c.limitKg), verdict: c.status || verdictFor(c.bagKg, c.limitKg),
        checkedBy: whoami(),
        checkedById: profile ? String(profile.id || "") : "",
        checkedByName: profile ? String(profile.name || "") : ""
      }));
    });
    (payload.attendance || []).forEach(function (r) {
      if (r.kind === "period") return;                 // periods are added per-check later
      jobs.push(fb.setDoc(fb.doc(sdb, "attendance", recordId(r.date, r.adm)),
        { date: r.date, admissionNo: String(r.adm), morning: !!r.present, markedBy: whoami(),
          markedById: profile ? String(profile.id || "") : "", markedByName: profile ? String(profile.name || "") : "" },
        { merge: true }));
    });
    return Promise.all(jobs).then(function () { return reload(); });
  }

  /* admin only: wipe the three data collections (students are kept unless asked) */
  function wipe(payload) {
    requireLive();
    payload = payload || {};
    var jobs = [];
    (payload.checks || []).forEach(function (c) { jobs.push(fb.deleteDoc(fb.doc(sdb, "bagChecks", c.id))); });
    (payload.attendance || []).forEach(function (r) { jobs.push(fb.deleteDoc(fb.doc(sdb, "attendance", r.id))); });
    (payload.students || []).forEach(function (s) { jobs.push(fb.deleteDoc(fb.doc(sdb, "students", s.adm))); });
    return Promise.all(jobs).then(function () { return reload(); });
  }

  /* admin only: everything, as plain rows for a CSV */
  function exportAll() {
    requireLive();
    var ids = { checks: [], attendance: [] };
    return Promise.all([
      fb.getDocs(fb.collection(sdb, "students")),
      fb.getDocs(fb.collection(sdb, "bagChecks")),
      fb.getDocs(fb.collection(sdb, "attendance"))
    ]).then(function (res) {
      var students = res[0].docs.map(function (d) { return studentRow(d.id, d.data()); });
      var checks = res[1].docs.map(function (d) { ids.checks.push(d.id); return checkRow(d.id, d.data(), students, cache.users); });
      var attendance = [];
      res[2].docs.forEach(function (d) {
        ids.attendance.push(d.id);
        attendance = attendance.concat(attendanceRows(d.id, d.data(), students));
      });
      return { students: students, checks: checks, attendance: attendance, ids: ids };
    });
  }

  /* --------------------------------------------------------------------------
     7b. SERVER CLOCK
     -------------------------------------------------------------------------- */
  /* The school day must not depend on each device's clock. A freshly issued
     Firebase token carries the moment the server signed it, which is accurate
     to the second and needs no extra rules or documents.
     Returns the difference in milliseconds: serverNow - deviceNow. */
  function syncClock() {
    try {
      if (!auth || !auth.currentUser) return Promise.resolve(0);
      return auth.currentUser.getIdTokenResult(true).then(function (r) {
        var ms = Date.parse(r && r.issuedAtTime);
        clockOffsetMs = isFinite(ms) ? (ms - Date.now()) : 0;
        return clockOffsetMs;
      }).catch(function () { return clockOffsetMs; });
    } catch (e) { return Promise.resolve(0); }
  }

  /* --------------------------------------------------------------------------
     8. GOOGLE SIGN-IN — placeholder, exactly as asked
     -------------------------------------------------------------------------- */
  /* When the school's Google Workspace is ready this becomes:
        var provider = new fb.GoogleAuthProvider();
        provider.setCustomParameters({ hd: "kbdav.org" });      // school domain only
        fb.signInWithPopup(auth, provider).then(...)            // then read users/{uid}
     Nothing else in the app has to change: the role still comes from Firestore. */
  function googleSignInPlaceholder() {
    return Promise.reject(new Error("not-connected"));
  }

  /* --------------------------------------------------------------------------
     9. PUBLIC SURFACE
     -------------------------------------------------------------------------- */
  global.DB = {
    init: init,
    on: on,
    off: off,
    reload: reload,
    get mode() { return mode; },
    get error() { return lastError; },
    get configured() { return isConfigured(); },
    syncClock: syncClock,
    cache: cache,
    auth: {
      loginStaff: loginStaff,
      loginParent: loginParent,
      logout: logout,
      session: session,
      googleSignIn: googleSignInPlaceholder
    },
    students: { add: addStudent, remove: removeStudent, replaceAll: replaceAll },
    staff: { add: addStaff, remove: removeStaff, find: findUserById },
    checks: { save: saveBagCheck },
    attendance: { saveRollCall: saveRollCall, savePeriodCheck: savePeriodCheck },
    admin: { replaceAll: replaceAll, wipe: wipe, exportAll: exportAll },
    /* the section codes actually present in the data, in school order.
       The page uses these instead of a hard-coded list, so a school with 48
       sections needs no code change — its students bring the list with them. */
    get sections() {
      var seen = {}, out = [];
      cache.students.forEach(function (st) {
        if (st.sec && !seen[st.sec]) { seen[st.sec] = 1; out.push(st.sec); }
      });
      var ORDER = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];
      out.sort(function (a, b) {
        var A = splitSection(a), B = splitSection(b);
        var ia = ORDER.indexOf(A.cls), ib = ORDER.indexOf(B.cls);
        if (ia !== ib) return ia - ib;
        return A.section < B.section ? -1 : A.section > B.section ? 1 : 0;
      });
      return out;
    },
    /* pure helpers, exported so they can be tested on their own */
    helpers: {
      emailForStaffId: emailForStaffId,
      emailForAdmission: emailForAdmission,
      recordId: recordId,
      splitSection: splitSection,
      joinSection: joinSection,
      studentRow: studentRow,
      studentDoc: studentDoc,
      userProfile: userProfile,
      checkRow: checkRow,
      attendanceRows: attendanceRows,
      verdictFor: verdictFor,
      limitForClass: limitForClass,
      todayStr: todayStr,
      daysAgoStr: daysAgoStr,
      DEMO_DOMAIN: DEMO_DOMAIN
    }
  };

  /* kick off as soon as the script is parsed; the UI listens for "ready" */
  init();
})(window);
