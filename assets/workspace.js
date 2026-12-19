/* Shared Signoff engine (EE, ME, and FW). Edit it in ee_design_review only; me_design_review and
   fw_design_review vendor it unchanged with tools/sync_engine.py. Tool specifics go in assets/config.js. */
/* Signoff workspace: which repositories hold which projects, and who can open them.

   - Tool repo (settings.toolRepo): the tool and the checklists. FTEs only.
   - Data repo (settings.dataRepo): internal projects and users.json. FTEs only.
   - One private repo per shared project (settings.prefix + name, e.g. review-ee-sensor-hub):
     the FTEs plus the contractors on that project.
   - settings.suiteRepos: the rest of the Signoff suite (the other discipline's tool and data
     repos, the hub). FTEs are invited to these too.

   GitHub enforces access, so a contractor's token only reaches their projects' repos.
   An FTE is anyone whose token can open the data repo. No DOM here; app.js renders.

   state: { login, projects: { id: doc }, roster, homes: { id: 'owner/repo' },
            cache: { 'owner/repo': { path: { sha } } }, dataAccess: 'ok' | 'none' | '' } */
(function (S) {
  'use strict';
  var M = S.model;

  // summarize(doc): the project summary every store writes into project files (app.js passes
  // model.projectSummary with the current checklists).
  function Workspace(settings, token, fetchImpl, summarize) {
    this.s = settings;
    this.summarize = summarize;
    this.token = token;
    this.fetch = fetchImpl;
    this.account = new S.GitHubAccount(token, fetchImpl);
  }

  Workspace.prototype.full = function (repo) { return this.s.owner + '/' + repo; };
  Workspace.prototype.dataFull = function () { return this.full(this.s.dataRepo); };
  Workspace.prototype.toolFull = function () { return this.full(this.s.toolRepo); };
  Workspace.prototype.store = function (repoFull, extra) {
    var parts = repoFull.split('/');
    return new S.GitHubStore(Object.assign({ owner: parts[0], repo: parts[1], branch: this.s.branch || 'main', dataPath: '', token: this.token, summarize: this.summarize }, extra || {}), this.fetch);
  };
  Workspace.prototype.dataStore = function () { return this.store(this.dataFull(), { dataPath: this.s.dataPath || '' }); };

  // Where a project lives. The data repo's shared map is the authority.
  Workspace.prototype.homeOf = function (state, id) {
    return M.sharedRepo(state.roster, id) || state.homes[id] || this.dataFull();
  };

  function copyState(st) {
    return {
      login: st.login || '', dataAccess: st.dataAccess || '',
      projects: Object.assign({}, st.projects), roster: st.roster || M.emptyRoster(),
      homes: Object.assign({}, st.homes), cache: Object.assign({}, st.cache)
    };
  }
  function subset(state, ws, repoFull) {
    var out = {};
    Object.keys(state.projects).forEach(function (id) { if (ws.homeOf(state, id) === repoFull) out[id] = state.projects[id]; });
    return out;
  }
  function absorb(state, res, repoFull) {
    Object.keys(res.projects).forEach(function (id) { state.projects[id] = res.projects[id]; state.homes[id] = repoFull; });
    state.cache[repoFull] = res.cache;
  }
  function denied(err) { return err && (err.status === 404 || err.status === 403); }

  /* Sync everything this person can reach. Resolves { state, errors, invitations, templates,
     version, pushed, dropped, gone }. A repository that fails is reported and skipped; the
     others still sync. Local copies are dropped when GitHub says a contractor lost access
     (`dropped`), and when a project this browser synced before no longer exists (`gone`):
     its file was deleted, or its repo left the shared map. opts.keepLocal(id) marks copies
     with unsynced edits; those are never dropped as gone, they're pushed back instead.
     opts.mergeOpts(id), opts.edited(id): handed to each store's sync (GitHubStore.sync). */
  Workspace.prototype.sync = function (state0, opts) {
    var ws = this, st = copyState(state0), errors = [], out = { pushed: 0, dropped: [], gone: [], templates: null, version: null };
    opts = opts || {};
    var msg = opts.message;
    var dataFull = ws.dataFull();
    var keep = opts.keepLocal || function () { return false; };
    function forget(ids) {
      ids.forEach(function (id) { delete st.projects[id]; delete st.homes[id]; if (out.gone.indexOf(id) < 0) out.gone.push(id); });
    }

    return (st.login ? Promise.resolve() : ws.account.user().then(function (u) { st.login = u.login.toLowerCase(); out.userName = u.name || u.login; }))
      .then(function () {
        // 1. The data repo. Only FTEs can open it.
        var mine = subset(st, ws, dataFull);
        return ws.dataStore().sync(mine, st.roster, st.cache[dataFull], {
          roster: true, deleteStrays: true, message: msg, onRetry: opts.onRetry,
          dropGone: true, keepLocal: keep, mergeOpts: opts.mergeOpts, edited: opts.edited,
          belongsHere: function (id, r) { return !M.sharedRepo(r, id); }
        }).then(function (res) {
          st.dataAccess = 'ok';
          st.roster = res.roster;
          absorb(st, res, dataFull);
          forget(res.gone || []);
          // Projects shared since we last synced now live in their own repo; keep the local
          // copy (with any unsynced edits) and let step 3 merge it there.
          res.moved.forEach(function (id) { st.homes[id] = M.sharedRepo(st.roster, id); });
          // A copy that last synced from a shared repo the shared map no longer lists (the
          // project was removed and its repo deleted) has nowhere to sync to: it goes too.
          forget(Object.keys(st.projects).filter(function (id) {
            var h = st.homes[id];
            if (!h || h === dataFull || M.sharedRepo(st.roster, id) || keep(id)) return false;
            return !!(st.cache[h] || {})['projects/' + id + '.json'];
          }));
          out.pushed += res.pushed;
        }).catch(function (err) {
          if (!denied(err)) throw err;
          // dataAccess is 'ok' only if this token opened the data repo before: the app clears it
          // when the token changes. Local projects don't make an FTE: the browser may hold
          // another person's copy (one browser, two tokens).
          var isOwner = st.login === ws.s.owner.toLowerCase();
          if (isOwner || st.dataAccess === 'ok') {
            // A settings or token problem, not a contractor: keep everything.
            errors.push({ repo: dataFull, message: 'Can’t open ' + dataFull + '. Check the repository name in Settings and that your token covers it.' });
          } else {
            // A contractor. Step 3 drops the projects their token can't reach, and the People
            // list goes too (the app keeps unsynced FTE work hidden; see sync() in app.js).
            st.dataAccess = 'none';
            st.roster = M.emptyRoster();
          }
        });
      })
      .then(function () {
        // 2. Checklists and the tool version, for FTEs.
        if (st.dataAccess !== 'ok') return;
        var toolFull = ws.toolFull();
        return ws.store(toolFull).sync({}, null, st.cache[toolFull], { tool: true, pullOnly: true, belongsHere: function () { return false; } })
          .then(function (res) { st.cache[toolFull] = res.cache; out.templates = res.templates; out.version = res.version; })
          .catch(function (err) { errors.push({ repo: toolFull, message: 'Couldn’t read checklists from ' + toolFull + ': ' + err.message }); });
      })
      .then(function () {
        // 3. Shared project repos: from the shared map for FTEs, from GitHub for contractors.
        if (st.dataAccess === 'ok') {
          var repos = {};
          Object.keys(st.roster.shared || {}).forEach(function (id) { var r = M.sharedRepo(st.roster, id); if (r) repos[r] = 1; });
          return Object.keys(repos);
        }
        return ws.account.listRepos(ws.s.owner, ws.s.prefix).then(function (names) {
          var reachable = names.map(function (n) { return ws.full(n); });
          // Access taken away: GitHub no longer lists the repo, so drop its projects here.
          Object.keys(st.projects).forEach(function (id) {
            if (reachable.indexOf(st.homes[id]) < 0) { out.dropped.push(id); delete st.projects[id]; delete st.homes[id]; }
          });
          return reachable;
        });
      })
      .then(function (repos) {
        return repos.reduce(function (chain, repoFull) {
          return chain.then(function () {
            // An FTE takes from a shared repo only the projects the shared map puts there, so a
            // file planted in one contractor's repo can't stand in for another project.
            var mine = st.dataAccess === 'ok' ? function (id) { return M.sharedRepo(st.roster, id).toLowerCase() === repoFull.toLowerCase(); } : undefined;
            return ws.store(repoFull).sync(subset(st, ws, repoFull), null, st.cache[repoFull], { message: msg, onRetry: opts.onRetry, belongsHere: mine, dropGone: true, keepLocal: keep, mergeOpts: opts.mergeOpts, edited: opts.edited })
              .then(function (res) { absorb(st, res, repoFull); forget(res.gone || []); out.pushed += res.pushed; })
              .catch(function (err) {
                if (denied(err) && st.dataAccess !== 'ok') {
                  Object.keys(subset(st, ws, repoFull)).forEach(function (id) { out.dropped.push(id); delete st.projects[id]; delete st.homes[id]; });
                } else {
                  errors.push({ repo: repoFull, message: denied(err) ? 'No access to ' + repoFull + ' yet. The repo owner needs to invite you.' : repoFull + ': ' + err.message });
                }
              });
          });
        }, Promise.resolve());
      })
      .then(function () {
        // 4. Invitations from this owner waiting to be accepted.
        return ws.account.invitations().then(function (inv) {
          out.invitations = inv.filter(function (i) { return i.owner && i.owner.toLowerCase() === ws.s.owner.toLowerCase(); });
        }).catch(function () { out.invitations = []; });
      })
      .then(function () {
        // 5. Signoff PL's Parts waiting to be started here (an FTE's, From Signoff PL). A token that
        // can't read PL, or a tool without config.pl, just skips it; the list keeps its last read.
        if (st.dataAccess !== 'ok' || !ws.s.plRepo || !ws.s.plTool) return;
        return ws.readPl(opts.plCache).then(function (r) { out.pl = r.pl; out.plCache = r.cache; }, function (err) {
          if (!denied(err)) errors.push({ repo: ws.full(ws.s.plRepo), message: 'Couldn’t read Signoff PL: ' + err.message });
        });
      })
      .then(function () {
        // Forget what was cached about repos nothing here uses any more (a deleted project's
        // repo, one this person lost access to), so no trace of those projects stays behind.
        var used = {};
        used[dataFull] = 1; used[ws.toolFull()] = 1;
        Object.keys(st.homes).forEach(function (id) { used[st.homes[id]] = 1; });
        Object.keys((st.roster && st.roster.shared) || {}).forEach(function (id) { var r = M.sharedRepo(st.roster, id); if (r) used[r] = 1; });
        Object.keys(st.cache).forEach(function (r) { if (!used[r]) delete st.cache[r]; });
        out.state = st; out.errors = errors; return out;
      });
  };

  /* Read Signoff PL's data repo for its projects' Parts waiting for this tool (model.plSlim). Each
     file is slimmed once and cached by blob sha; the cache carries the slim shape's version (bump
     PL_CACHE_V whenever plSlim keeps something new, or unchanged files never gain it). Resolves
     { pl: { at, projects: [slim] }, cache: { v, files: { path: { sha, doc } } } }. */
  var PL_CACHE_V = 1;
  Workspace.prototype.readPl = function (cache) {
    var ws = this, tool = ws.s.plTool, store = ws.store(ws.full(ws.s.plRepo), { summarize: null });
    var old = cache && cache.v === PL_CACHE_V && cache.files && cache.files[tool] ? cache.files[tool] : {};
    return store.snapshot().then(function (snap) {
      var files = snap.entries.filter(function (e) { return e.type === 'blob' && /^projects\/[^/]+\.json$/.test(e.path); }), next = {};
      return files.reduce(function (chain, e) {
        return chain.then(function () {
          if (old[e.path] && old[e.path].sha === e.sha) { next[e.path] = old[e.path]; return; }
          return store.blob(e.sha).then(function (text) {
            var doc = null;
            try { doc = M.plSlim(JSON.parse(text), tool); } catch (err) { /* not JSON: skipped */ }
            next[e.path] = { sha: e.sha, doc: doc };   // a file that isn't a PL project is cached as null, so it isn't read again
          });
        });
      }, Promise.resolve()).then(function () {
        var files2 = {}; files2[tool] = next;
        return { pl: { at: new Date().toISOString(), projects: Object.keys(next).sort().map(function (k) { return next[k].doc; }).filter(Boolean) }, cache: { v: PL_CACHE_V, files: files2 } };
      });
    });
  };

  /* Throw away unsynced local changes: fetch what GitHub has now for each project in `ids`
     (and the People list when `roster` is true). Nothing is pushed. Resolves
     { projects: { id: doc | null }, roster: rosterOrNull, failed: [{ id, message }] }.
     A null project was never synced, so the caller removes it; likewise a People list that
     was never synced comes back empty. Only cached blob shas are kept between syncs, so
     anything that was synced has to be fetched again. Each item succeeds or fails on its
     own ('roster' stands for the People list in `failed`). */
  Workspace.prototype.discard = function (state, ids, roster) {
    var ws = this, out = { projects: {}, roster: null, failed: [] }, snaps = {};
    function snap(repoFull) {
      if (!snaps[repoFull]) {
        var store = repoFull === ws.dataFull() ? ws.dataStore() : ws.store(repoFull);
        snaps[repoFull] = store.snapshot().then(function (s) { return { store: store, entries: s.entries }; });
      }
      return snaps[repoFull];
    }
    function read(repoFull, path) {
      return snap(repoFull).then(function (s) {
        var e = s.entries.filter(function (x) { return x.path === s.store.dataDir() + path; })[0];
        return e ? s.store.blob(e.sha).then(function (t) { return JSON.parse(t); }) : null;
      });
    }
    // Synced at least once = the last sync recorded its file. Anything else only ever lived here.
    function everSynced(id) {
      var repo = ws.homeOf(state, id);
      var dir = repo === ws.dataFull() ? ws.dataStore().dataDir() : '';
      return !!((state.cache || {})[repo] || {})[dir + 'projects/' + id + '.json'];
    }
    function fail(id) { return function (err) { out.failed.push({ id: id, message: err.message, status: err.status }); }; }
    return ids.reduce(function (chain, id) {
      return chain.then(function () {
        if (!everSynced(id)) { out.projects[id] = null; return; }
        return read(ws.homeOf(state, id), 'projects/' + id + '.json').then(function (doc) { out.projects[id] = doc; }, fail(id));
      });
    }, Promise.resolve()).then(function () {
      if (!roster) return;
      var rosterPath = ws.dataStore().dataDir() + 'users.json';
      if (!((state.cache || {})[ws.dataFull()] || {})[rosterPath]) { out.roster = M.emptyRoster(); return; }
      return read(ws.dataFull(), 'users.json').then(function (r) { out.roster = M.mergeRosters(M.emptyRoster(), r); }, fail('roster'));
    }).then(function () { return out; });
  };

  /* Move a project into its own private repository and invite people to it.
     Steps, each safe to repeat if a later one fails:
       1. create <prefix><name> (or adopt it if it already holds this project)
       2. write the project there
       3. record it in the shared map (the next sync commits that to the data repo and
          deletes the data repo's copy)
       4. invite the FTEs and the chosen contractors */
  Workspace.prototype.share = function (state0, projectId, contractors, log) {
    var ws = this, st = copyState(state0), doc = st.projects[projectId];
    log = log || function () {};
    if (!doc) return Promise.reject(new Error('Unknown project'));
    var existing = M.sharedRepo(st.roster, projectId);
    var base = ws.s.prefix + M.slugify(doc.meta.name).slice(0, 60), repoFull;

    function pickRepo() {
      if (existing) return Promise.resolve(existing);
      return ws.account.ownerType(ws.s.owner).then(function (type) {
        var isOrg = type === 'Organization';
        function attempt(n) {
          var name = n === 1 ? base : base + '-' + n;
          log('Creating private repository ' + ws.full(name) + '…');
          return ws.account.createRepo(ws.s.owner, name, isOrg, 'Signoff review: ' + doc.meta.name).then(function () {
            // Contractors get push access; a review repo has no use for GitHub Actions, so a
            // workflow pushed there can't run. Best effort: the share goes on without it.
            return ws.account.disableActions(ws.s.owner, name).catch(function () { log('Couldn’t turn off GitHub Actions on ' + ws.full(name) + '; do it in the repo settings.'); });
          }).then(function () { return ws.full(name); })
            .catch(function (err) {
              if (err.status !== 422 || n >= 9) throw err;
              // The name is taken. Adopt it if an earlier, interrupted share made it.
              return ws.store(ws.full(name)).snapshot().then(function (snap) {
                var mineThere = snap.entries.some(function (e) { return e.path === 'projects/' + projectId + '.json'; });
                var empty = snap.entries.every(function (e) { return e.path === 'README.md' || e.type === 'tree'; });
                if (mineThere || empty) { log('Using existing ' + ws.full(name)); return ws.full(name); }
                return attempt(n + 1);
              }, function () { return attempt(n + 1); });
            });
        }
        return attempt(1);
      });
    }

    return pickRepo().then(function (full) {
      repoFull = full;
      log('Copying the review into ' + repoFull + '…');
      // A brand-new repository can take a moment before its first commit is readable.
      function push(tries) {
        var one = {}; one[projectId] = doc;
        return ws.store(repoFull).sync(one, null, st.cache[repoFull], { message: 'Signoff: share ' + doc.meta.name })
          .catch(function (err) {
            if ((err.status === 409 || err.status === 404) && tries < 5) return new Promise(function (r) { setTimeout(r, 1200); }).then(function () { return push(tries + 1); });
            throw err;
          });
      }
      return push(1);
    }).then(function (res) {
      absorb(st, res, repoFull);
      // Every checker's files for this project move with it: Fabcheck's runs and packages
      // (docs/fabcheck-link.md) and Pincheck's runs (pincheck/docs/send-to-signoff-ee.md).
      return ws.checkerDirs().reduce(function (chain, dir) {
        return chain.then(function () { return ws.moveChecker(projectId, dir, ws.dataFull(), repoFull, log); });
      }, Promise.resolve());
    }).then(function () {
      var shared = Object.assign({}, st.roster.shared);
      shared[projectId] = M.stamp({ id: projectId, repo: repoFull, name: doc.meta.name }, st.login);
      st.roster = Object.assign({}, st.roster, { shared: shared });
      var ftes = M.liveUsers(st.roster).filter(function (u) { return u.role === 'fte'; }).map(function (u) { return u.login; });
      var people = ftes.concat(contractors || []).filter(function (l, i, a) {
        return l && a.indexOf(l) === i && l !== st.login && l !== ws.s.owner.toLowerCase();
      });
      return ws.inviteTo(repoFull, people, log).then(function (failed) {
        return { state: st, repo: repoFull, failedInvites: failed };
      });
    });
  };

  /* The folders a checker stores files in next to a review (config.runs.dir, config.previews.dir,
     config.pincheck.dir): fabcheck/ and pincheck/ for Signoff EE, and rework/ for the pictures of
     bring-up reworks (config.rework; model.reworkPicPath), and releases/ for firmware releases
     (config.releases, Signoff FW; model.releaseDir), and datasheets/ for the PDFs on Scribe blocks
     (config.spec.datasheets, Signoff EE; model.specDatasheets). */
  var CHECKERS = { 'fabcheck/': 'Fabcheck', 'pincheck/': 'Pincheck', 'partcheck/': 'Partcheck', 'rework/': 'rework picture', 'releases/': 'firmware release', 'datasheets/': 'datasheet' };
  Workspace.prototype.checkerDirs = function () {
    var C = window.SIGNOFF_CONFIG || {}, out = [];
    [C.runs && C.runs.dir, C.previews && C.previews.dir, C.pincheck && C.pincheck.dir, C.rework && 'rework/', C.releases && 'releases/', C.spec && C.spec.datasheets && 'datasheets/'].forEach(function (d) {
      if (typeof d === 'string' && /^[a-z0-9_-]+\/$/.test(d) && out.indexOf(d) < 0) out.push(d);
    });
    return out;
  };

  /* Copy a project's files in a checker's folder (<dir><id>/, e.g. fabcheck/<id>/) from one repo
     to another, then delete them from the first. Safe to repeat: files already there are skipped,
     and the source is only cleared once the copy has landed. */
  Workspace.prototype.moveChecker = function (projectId, dir, fromFull, toFull, log) {
    var ws = this, name = CHECKERS[dir] || dir.slice(0, -1);
    log = log || function () {};
    var src = fromFull === ws.dataFull() ? ws.dataStore() : ws.store(fromFull);
    var dst = toFull === ws.dataFull() ? ws.dataStore() : ws.store(toFull);
    var fromDir = src.dataDir() + dir + projectId + '/', toDir = dst.dataDir() + dir + projectId + '/';
    return src.listTree(fromDir).then(function (list) {
      if (!list.length) return;
      log('Moving ' + list.length + ' ' + name + ' file' + (list.length === 1 ? '' : 's') + ' to ' + toFull + '…');
      var files = [], next = 0;
      function worker() {
        if (next >= list.length) return Promise.resolve();
        var e = list[next++];
        return src.blobBytes(e.sha).then(function (bytes) {
          files.push({ path: toDir + e.path.slice(fromDir.length), bytes: bytes });
          return worker();
        });
      }
      return Promise.all([worker(), worker(), worker(), worker()]).then(function () {
        return dst.putFiles(files, { message: 'Signoff: move ' + name + ' files for ' + projectId });
      }).then(function () {
        return src.putFiles(list.map(function (e) { return { path: e.path, remove: true }; }), { message: 'Signoff: ' + name + ' files for ' + projectId + ' moved to ' + toFull });
      });
    });
  };

  // Invite people to one repository. Resolves with the logins that failed.
  Workspace.prototype.inviteTo = function (repoFull, logins, log) {
    var ws = this, failed = [];
    log = log || function () {};
    return logins.reduce(function (chain, login) {
      return chain.then(function () {
        log('Inviting ' + login + ' to ' + repoFull + '…');
        return ws.store(repoFull).invite(login).catch(function (err) { failed.push({ login: login, repo: repoFull, message: err.message, status: err.status }); });
      });
    }, Promise.resolve()).then(function () { return failed; });
  };

  Workspace.prototype.revokeFrom = function (repoFull, logins, log) {
    var ws = this, failed = [];
    log = log || function () {};
    return logins.reduce(function (chain, login) {
      return chain.then(function () {
        log('Removing ' + login + ' from ' + repoFull + '…');
        return ws.store(repoFull).revoke(login).catch(function (err) { failed.push({ login: login, repo: repoFull, message: err.message, status: err.status }); });
      });
    }, Promise.resolve()).then(function () { return failed; });
  };

  // The repositories only FTEs are on: this tool's tool and data repos, plus the rest of the
  // suite (settings.suiteRepos: the other discipline's tool and data repos, the hub).
  Workspace.prototype.internalRepos = function () {
    var ws = this, repos = [this.toolFull(), this.dataFull()];
    (this.s.suiteRepos || []).forEach(function (r) { var f = ws.full(r); if (repos.indexOf(f) < 0) repos.push(f); });
    return repos;
  };

  // Every repository an FTE needs: the internal ones, each shared project of this tool, and `others`:
  // every other tool's shared repos (suiteShared below), so making someone an FTE here covers the
  // whole suite (Chris, 2026-11-12).
  Workspace.prototype.fteRepos = function (state, others) {
    var repos = this.internalRepos();
    Object.keys((state.roster && state.roster.shared) || {}).forEach(function (id) {
      var r = M.sharedRepo(state.roster, id);
      if (r && repos.indexOf(r) < 0) repos.push(r);
    });
    (others || []).forEach(function (r) { if (repos.indexOf(r) < 0) repos.push(r); });
    return repos;
  };

  // The shared review repos of every tool in the suite (settings.sharedPrefixes: review-ee-, review-pl-,
  // and so on) that this token can see, as owner/name. Only someone who can see them all (the owner, or
  // an admin) can invite to them, so a shorter list from anyone else changes nothing they could do.
  Workspace.prototype.suiteShared = function () {
    var ws = this, prefixes = (this.s.sharedPrefixes || []).map(function (p) { return String(p).toLowerCase(); });
    if (!prefixes.length) return Promise.resolve([]);
    return ws.account.listRepos(ws.s.owner, '').then(function (names) {
      return names.filter(function (n) { n = n.toLowerCase(); return prefixes.some(function (p) { return n.indexOf(p) === 0; }); })
        .map(function (n) { return ws.full(n); }).sort();
    });
  };

  // Collaborators and pending invitations of one repository.
  Workspace.prototype.access = function (repoFull) {
    var st = this.store(repoFull);
    return Promise.all([st.collaborators(), st.invitations().catch(function () { return []; })])
      .then(function (r) { return { collaborators: r[0], invited: r[1].map(function (i) { return i.login; }) }; });
  };

  S.Workspace = Workspace;

  /* A notional board picture (docs/fabcheck-link.md, "Notional pictures"; config.previews.notional): before any
     Fabcheck run, a sketch of the board kept in the review's preview folder (<previews.dir><id>/preview/), written
     the way Fabcheck writes a run's pictures but with tool "signoff", notional: true, and no runId, so Signoff EE's
     overview and Signoff PL's tiles show it as they show a render. Fabcheck's next stored run replaces the index.
     It's never written over a run's pictures. img: { bytes, type ('image/webp' | 'image/png'), w, h }. */
  var FILES = ['board.webp', 'board.png'];
  S.notional = {
    is: function (doc) { return !!doc && doc.tool === 'signoff' && doc.notional === true; },
    index: function (img, at, by) {
      return { v: 1, tool: 'signoff', notional: true, at: at, by: by, hero: 'board',
        images: [{ key: 'board', file: img.type === 'image/webp' ? 'board.webp' : 'board.png', type: img.type, w: img.w, h: img.h }] };
    },
    // Reads the folder's index and refuses (err.code 'run') when it isn't a notional one, then commits on the head
    // it read, and reads again when someone pushed in between. make(sha) gives the files to write; sha maps paths.
    change: function (store, dir, make, message) {
      var tries = 0;
      function once() {
        tries++;
        return store.snapshot().then(function (snap) {
          var sha = {};
          snap.entries.forEach(function (e) { if (e.type === 'blob') sha[e.path] = e.sha; });
          var idx = sha[dir + 'index.json'];
          return (idx ? store.blobBytes(idx).then(function (b) { try { return JSON.parse(new TextDecoder().decode(b)) || {}; } catch (e) { return {}; } }) : Promise.resolve(null)).then(function (doc) {
            if (doc && !S.notional.is(doc)) { var e = new Error('A Fabcheck run\u2019s pictures are stored there now'); e.code = 'run'; throw e; }
            return store.putFiles(make(sha), { message: message, head: snap.head });
          });
        }).catch(function (err) { if (err && err.code === 'moved' && tries < 4) return once(); throw err; });
      }
      return once();
    },
    set: function (store, dir, img, at, by, message) {
      if (img.type !== 'image/webp' && img.type !== 'image/png') return Promise.reject(new Error('Only WebP or PNG is stored'));
      var index = S.notional.index(img, at, by), file = index.images[0].file;
      return S.notional.change(store, dir, function (sha) {
        var files = [{ path: dir + file, bytes: img.bytes }, { path: dir + 'index.json', text: JSON.stringify(index, null, 2) + '\n' }];
        FILES.forEach(function (n) { if (n !== file && sha[dir + n]) files.push({ path: dir + n, remove: true }); });
        return files;
      }, message);
    },
    remove: function (store, dir, message) {
      return S.notional.change(store, dir, function (sha) {
        return ['index.json'].concat(FILES).filter(function (n) { return sha[dir + n]; }).map(function (n) { return { path: dir + n, remove: true }; });
      }, message);
    }
  };
})(window.Signoff = window.Signoff || {});
