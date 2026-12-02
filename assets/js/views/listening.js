/* 听力：年份 → 级别 → 套次 → 题型；每套提供「完整版」与「精听版」
   播放来源优先级：用户直链 > 本地真题原音(assets/audio/<年份>/) > 在线真题原音 > 本地导入(IndexedDB) > 语音合成
   数据现实：在线原音是整卷一段，没有逐题时间戳；逐句精听只能基于有原文的 10 套。 */
window.CET = window.CET || {};

(function () {
  var UI = function () { return CET.ui; };
  var ui = { setId: null, level: "ALL", year: 2025, exam: null, mode: null, type: "ALL" };
  var player = { idx: -1, playing: false, auto: true, loop: false, hideText: false, rate: 1, timer: null };
  var token = 0;
  var draft = {};       // 未提交的选择：qi -> 选项下标
  var revealed = false; // 当前套题是否已「查看答案」
  var audioURLs = {};   // setId -> objectURL（从 IndexedDB 恢复或在导入后创建）
  var audioMeta = {};   // setId -> {name,size,duration}
  var linkFailed = {};  // setId -> true（该直链已判定不可播）
  var blobFailed = {};  // setId -> true（本地音频已判定不可播）
  var sourceMode = "tts"; // 当前详情页实际使用的来源：link | blob | tts
  var storeLoaded = false;
  var pendingAudio = [];  // 批量导入后未匹配到套题的音频（也保存在 IndexedDB 里）
  var batch = { busy: false, last: null }; // 批量导入进度与最近一次结果
  var stopAt = null;      // 原音模式下「播到本句结束就停」的时间点（秒）
  var fullView = null;    // 当前整页展开的篇目：{ section, backdrop, btn, escHandler, ancestors }
  // 每句独立的倍速 / 循环 / 遍数：按套 + 句 id 存在 localStorage（刷新、切篇后仍保留）
  // v5：旧版本可能保存了高于 1× 的逐句倍速，不能让它继续覆盖原版语速。
  var LINE_CTL_KEY = "cet.listening.lineCtl.v5";
  // 用户手动校准的句界：setId -> 句 id -> {s, e}（秒）。刷新后保留，优先级高于实测/估算。
  var BOUND_KEY = "cet.listening.bounds.v3";
  var customBounds = {};  // setId -> { lineIndex: {s, e} }
  function loadBounds() {
    try {
      var raw = localStorage.getItem(BOUND_KEY);
      customBounds = raw ? (JSON.parse(raw) || {}) : {};
    } catch (e) { customBounds = {}; }
  }
  function saveBounds() {
    try { localStorage.setItem(BOUND_KEY, JSON.stringify(customBounds)); } catch (e) { /* 忽略 */ }
  }
  function getBound(setId, i) {
    var b = customBounds[setId] && customBounds[setId][i];
    return (b && isFinite(b.s) && isFinite(b.e) && b.e > b.s) ? b : null;
  }
  function setBound(setId, i, s, e) {
    customBounds[setId] = customBounds[setId] || {};
    customBounds[setId][i] = { s: s, e: e };
    saveBounds();
  }
  function clearBound(setId, i) {
    if (!customBounds[setId]) return;
    delete customBounds[setId][i];
    saveBounds();
  }
  loadBounds();
  var lineRates = {};     // 句 id -> 倍速（0.5–2.0，步进 0.05）
  var lineLoops = {};     // 句 id -> 是否开启单句循环
  var lineReps = {};      // 句 id -> 循环遍数（1/3/5/10）
  var loopLine = -1;      // 当前正在循环播放的句 id，-1 表示没有
  var loopDone = 0;       // 当前循环已经播完的遍数
  var loopTotal = 1;      // 本句循环的目标遍数
  var passLoop = -1;      // 本篇循环：篇下标，-1 表示关闭

  // 页面加载即恢复 IndexedDB 里用户导入过的音频（刷新/重启后仍在）
  function loadAudioStore() {
    if (storeLoaded || !CET.audioStore) return;
    storeLoaded = true;
    CET.audioStore.all().then(function (map) {
      pendingAudio = [];
      Object.keys(map).forEach(function (id) {
        var rec = map[id];
        if (rec.pending) {
          pendingAudio.push({
            pid: rec.id, name: rec.name, size: rec.size, blob: rec.blob,
            reason: rec.reason || "", at: rec.at || 0
          });
          return;
        }
        audioMeta[id] = { name: rec.name, size: rec.size, duration: rec.duration };
        if (!audioURLs[id]) {
          try { audioURLs[id] = URL.createObjectURL(rec.blob); } catch (e) { /* 忽略 */ }
        }
      });
      pendingAudio.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
      // 只在年份列表页刷新；已进入某套题时不要重绘，否则会销毁正在播放的音频元素
      if (CET.app.current === "listening" && !ui.exam) CET.app.rerender();
    }).catch(function () { /* 不支持 IndexedDB 时静默降级到语音合成 */ });
  }

  function getLinkByKey(key) {
    var links = (CET.store.state.listening && CET.store.state.listening.links) || {};
    var v = links[key];
    return v && typeof v === "string" ? v.trim() : "";
  }

  function setLinkByKey(key, url) {
    CET.store.state.listening.links = CET.store.state.listening.links || {};
    if (url) CET.store.state.listening.links[key] = url;
    else delete CET.store.state.listening.links[key];
    CET.store.save();
  }

  function getLink(set) { return getLinkByKey(set.id); }
  function setLink(set, url) { setLinkByKey(set.id, url); }

  function fmtSize(n) {
    if (!n) return "";
    return n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
  }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  // 复制链接：clipboard -> execCommand -> 弹出可选中的手动复制框
  function copyText(text, btn) {
    function done(ok) {
      if (ok) {
        UI().toast("已复制链接", "success");
        return;
      }
      UI().toast("自动复制失败，请在弹出的窗口里手动复制", "warn");
      try { window.prompt("请手动复制下面的链接（Ctrl+C）", text); } catch (e) { /* 忽略 */ }
    }
    function viaExec() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      done(ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, viaExec);
    } else {
      viaExec();
    }
  }

  var PLAY_ICO = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z"/></svg>';
  var PAUSE_ICO = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
  var SPEAK_SM = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 9.5v5h3.5L12 19V5l-4.5 4.5H4z"/><path d="M16 8.5a5 5 0 0 1 0 7"/></svg>';

  function setOf(id) {
    var all = (CET.data.listening || []).concat(CET.data.listening2025 || []).concat(CET.data.listeningExtra || []);
    var s = all.filter(function (x) { return x.id === id; })[0];
    if (s && !s.lineBounds) {
      var m = CET.data.listeningBounds || {};
      if (m[s.id]) { s.lineBounds = m[s.id]; }
    }
    return s;
  }

  function levelTag(level) {
    return '<span class="tag ' + (level === "CET4" ? "accent" : "teal") + '">' +
      (level === "CET4" ? "四级" : "六级") + "</span>";
  }

  function stopAll() {
    token += 1;
    player.playing = false;
    if (player.timer) { clearTimeout(player.timer); player.timer = null; }
    var a = document.getElementById("origAudio");
    if (a) { try { a.pause(); } catch (e) { /* 忽略 */ } }
    document.querySelectorAll(".tp-audio").forEach(function (clip) {
      try { clip.pause(); } catch (e) { /* 忽略 */ }
    });
    UI().stopSpeak();
    updatePlayBtn();
  }

  function updatePlayBtn() {
    var btn = document.getElementById("playBig");
    if (btn) {
      btn.innerHTML = player.playing ? PAUSE_ICO : PLAY_ICO;
      btn.classList.toggle("playing", player.playing);
      btn.setAttribute("aria-label", player.playing ? "暂停" : "播放");
    }
    var state = document.getElementById("playerState");
    if (state) {
      if (player.playing) state.textContent = sourceMode === "tts" ? "播放中" : "原音播放中";
      else if (player.idx >= 0) state.textContent = "已暂停";
      else state.textContent = sourceMode === "tts" ? "播放全文" : "播放原音";
    }
  }

  function setStatus(text) {
    var el = document.getElementById("playerStatus");
    if (el) el.textContent = text;
  }

  function setHint(text, tone) {
    var el = document.getElementById("playHint");
    if (!el) return;
    el.textContent = text;
    el.className = "play-hint" + (tone ? " " + tone : "");
  }

  function highlight(idx) {
    document.querySelectorAll("[data-line]").forEach(function (el) {
      var on = parseInt(el.getAttribute("data-line"), 10) === idx;
      el.classList.toggle("active", on);
      if (on) {
        var box = el.parentNode ? el.parentNode.parentNode : null;
        if (box && box.tagName === "DETAILS" && box.open && el.scrollIntoView) {
          try { el.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (e) { /* 忽略 */ }
        }
      }
    });
    var set = ui.setId ? setOf(ui.setId) : null;
    if (set && idx >= 0) {
      setStatus("第 " + (idx + 1) + " / " + set.lines.length + " 句");
      var bar = document.getElementById("lineBar");
      if (bar) bar.style.width = Math.round(((idx + 1) / set.lines.length) * 100) + "%";
    } else {
      setStatus("未开始");
      var bar2 = document.getElementById("lineBar");
      if (bar2) bar2.style.width = "0%";
    }
  }

  function playLine(i) {
    var set = setOf(ui.setId);
    if (!set || !set.lines || !set.lines.length) return;
    if (sourceMode !== "tts") {
      setHint("当前是整段原音，不支持逐句播放；请拖动音频进度条定位", "warn");
      return;
    }
    if (i < 0) i = 0;
    if (i >= set.lines.length) i = set.lines.length - 1;
    stopAll();
    var my = token;
    player.idx = i;
    player.playing = true;
    updatePlayBtn();
    highlight(i);
    setHint("正在朗读第 " + (i + 1) + " 句…", "");

    var line = set.lines[i];
    // speak() 必须在点击事件的同步调用栈里触发，否则会被自动播放策略拦截
    UI().speak(line.en, {
      rate: player.rate,
      onstart: function () {
        if (my !== token) return;
        setHint("播放中 · 第 " + (i + 1) + " / " + set.lines.length + " 句", "ok");
      },
      onerror: function () {
        if (my !== token) return;
        setHint("没有声音：浏览器拦截了播放，请再点一次圆形播放按钮", "bad");
      },
      onend: function (err) {
        if (my !== token) return;
        if (err) {
          player.playing = false;
          updatePlayBtn();
          return;
        }
        if (player.auto && i + 1 < set.lines.length) {
          player.timer = setTimeout(function () {
            player.timer = null;
            if (my !== token) return;
            playLine(i + 1);
          }, 420);
        } else if (player.auto && player.loop && set.lines.length) {
          player.timer = setTimeout(function () {
            player.timer = null;
            if (my !== token) return;
            playLine(0);
          }, 600);
        } else {
          player.playing = false;
          updatePlayBtn();
          setHint("已读完第 " + (i + 1) + " 句（共 " + set.lines.length + " 句）", "ok");
        }
      }
    });
  }

  function pausePlay() {
    stopAll();
    highlight(player.idx);
    setHint("已暂停，再点播放继续", "");
  }

  /* ---------------- 套题列表 ---------------- */

  function levelName(lv) { return lv === "CET4" ? "四级" : lv === "CET6" ? "六级" : ""; }

  // 文件名解析：年份 / 月份 / 级别（覆盖中文与数字两种常见写法）
  function parseAudioName(name) {
    var base = String(name || "").replace(/^.*[\\/]/, "")
      .replace(/\.(mp3|m4a|wav|ogg|aac|flac|mp4|webm)$/i, "");
    var ym = base.match(/(20\d{2})/);
    var year = ym ? parseInt(ym[1], 10) : null;
    var month = null;
    var mm = base.match(/(\d{1,2})\s*月/);
    if (mm) month = parseInt(mm[1], 10);
    if ((!month || month < 1 || month > 12) && ym) {
      // 「2023-06-CET4」「2021.6 cet6」「2019_06_1」等：取年份后面第一个 1–12 的数字
      var rest = base.slice(base.indexOf(ym[1]) + 4);
      var m2 = rest.match(/(?:^|[^0-9])(0?[1-9]|1[0-2])(?=[^0-9]|$)/);
      if (m2) month = parseInt(m2[1], 10);
    }
    if (month && (month < 1 || month > 12)) month = null;
    var level = null;
    if (/cet[\s_-]*4|四级|4\s*级|level\s*4/i.test(base)) level = "CET4";
    else if (/cet[\s_-]*6|六级|6\s*级|level\s*6/i.test(base)) level = "CET6";
    return { year: year, month: month, level: level };
  }

  function findTargets(p) {
    if (!p.year) return [];
    return (CET.data.listening || []).filter(function (s) {
      if (p.level && s.level !== p.level) return false;
      if (s.year !== p.year) return false;
      if (p.month && parseInt(s.session, 10) !== p.month) return false;
      return true;
    });
  }

  function onlineFor(set) {
    var lib = CET.data.listeningAudioOnline;
    return (lib && lib.matched && lib.matched[set.id]) || null;
  }

  function isLocalAudio(p) {
    return typeof p === "string" && p.indexOf("assets/audio/") === 0;
  }

  function builtinFor(set) {
    if (set.audio) return set.audio;
    var map = (CET.store.state.listening && CET.store.state.listening.builtin) || {};
    return map[set.id] || "";
  }

  function setBuiltin(setId, path) {
    CET.store.state.listening = CET.store.state.listening || {};
    CET.store.state.listening.builtin = CET.store.state.listening.builtin || {};
    if (path) CET.store.state.listening.builtin[setId] = path;
    else delete CET.store.state.listening.builtin[setId];
    CET.store.save();
  }

  function quotaMessage(err) {
    var name = err && err.name;
    var msg = String((err && err.message) || "");
    if (name === "QuotaExceededError" || (err && err.code === 22) || /quota|storage/i.test(msg)) {
      return "本地存储空间不足（QuotaExceededError），请在套题详情页移除不用的音频后重试";
    }
    return "写入本地数据库失败：" + (msg || "未知错误");
  }

  function setBatchProgress(text, tone) {
    var el = document.getElementById("batchProgress");
    if (!el) return;
    el.textContent = text;
    el.className = "tiny batch-progress" + (tone ? " " + tone : "");
  }

  function batchResultsHtml() {
    if (!batch.last) return "";
    var s = batch.last.stat;
    var rows = batch.last.results.map(function (r) {
      var txt = "";
      var cls = "";
      if (r.kind === "ok") {
        cls = "br-ok";
        txt = "已自动匹配 → " + levelName(r.target.level) + " " + r.target.year + " " +
          UI().esc(r.target.session) + " · " + UI().esc(r.target.title) +
          (r.overwrote ? "（覆盖原有音频）" : "");
      } else if (r.kind === "unmatched") {
        cls = "br-warn";
        txt = "未匹配：" + r.reason + "（见下方待匹配列表）";
      } else {
        cls = "br-bad";
        txt = "失败：" + r.reason;
      }
      return '<div class="batch-row"><span class="br-name">' + UI().esc(r.name) + "</span>" +
        '<span class="br-res ' + cls + '">' + txt + "</span></div>";
    }).join("");
    return '<div class="batch-sum">' +
      '<span class="tag success">成功 ' + s.ok + "</span>" +
      '<span class="tag accent">自动匹配 ' + s.auto + "</span>" +
      '<span class="tag">未匹配 ' + s.unmatched + "</span>" +
      '<span class="tag danger">失败 ' + s.fail + "</span>" +
      '<span class="tiny dim">共 ' + s.total + " 个文件</span></div>" +
      '<div class="batch-results">' + rows + "</div>";
  }

  function pendingOptionsHtml() {
    return '<option value="">选择套题…</option>' + (CET.data.listening || []).map(function (s) {
      return '<option value="' + s.id + '">' + levelName(s.level) + " · " + s.year + " " +
        UI().esc(s.session) + " · " + UI().esc(s.title) + "</option>";
    }).join("");
  }

  function pendingHtml() {
    if (!pendingAudio.length) return "";
    return '<div class="pending-wrap"><div class="row between wrap" style="margin-bottom:6px">' +
      '<b class="small">未匹配音频（' + pendingAudio.length + " 个）</b>" +
      '<span class="tiny dim">选择套题后点「绑定」；文件已保存在本机</span></div>' +
      pendingAudio.map(function (p) {
        return '<div class="pending-item" data-pid="' + UI().esc(p.pid) + '">' +
          '<div class="pending-main"><span class="br-name">' + UI().esc(p.name) + "</span>" +
            '<span class="tiny dim">' + fmtSize(p.size) + (p.reason ? " · " + UI().esc(p.reason) : "") + "</span></div>" +
          '<select class="pending-select" data-pending-select="' + UI().esc(p.pid) + '">' + pendingOptionsHtml() + "</select>" +
          '<button class="btn sm" type="button" data-bind="' + UI().esc(p.pid) + '">绑定</button>' +
          '<button class="res-copy" type="button" data-drop="' + UI().esc(p.pid) + '">忽略</button>' +
        "</div>";
      }).join("") + "</div>";
  }

  function builtinLibHtml() {
    var lib = CET.data.listeningAudioOnline || { matched: {}, unmatched: [], source: {}, total: 0 };
    var un = (lib.unmatched || []).filter(function (u) {
      return ui.level === "ALL" || u.level === ui.level;
    });
    var boundCount = Object.keys(lib.matched || {}).length;
    var src = lib.source || {};
    var body = un.length
      ? '<details class="fold" style="margin-top:8px"><summary>未匹配到现有套题的在线原音（' + un.length + ' 条，可单独试听）</summary>' +
        '<div class="fold-body"><div class="online-list">' + un.map(function (u) {
          return '<div class="online-item">' +
            '<div class="pending-main"><span class="br-name">' + levelName(u.level) + " " + u.year + "-" +
              (u.month < 10 ? "0" + u.month : u.month) + " 第" + u.set + "套</span>" +
              '<span class="res-url">' + UI().esc(u.url) + "</span></div>" +
            '<button class="btn sm" type="button" data-online-play="' + UI().esc(u.url) + '">试听</button>' +
            '<button class="res-copy" type="button" data-copy="' + UI().esc(u.url) + '">复制地址</button>' +
          "</div>";
        }).join("") + "</div></div></details>"
      : "";
    return '<div class="card audio-lib-card">' +
      '<div class="row between wrap" style="gap:10px">' +
        '<div><h3 style="font-size:15px">历年真题原音（在线）</h3>' +
          '<p class="tiny dim" style="margin-top:4px">音频来源：' +
            '<a href="' + UI().esc(src.site || "https://couldyyy9.github.io/cet-website/") + '" target="_blank" rel="noopener noreferrer">' + UI().esc(src.name || "Couldyyy9/cet-website 真题库") + "</a>" +
            "（" + UI().esc(src.license || "MIT（仅覆盖源代码）") + "）。" +
            "整卷录音、需联网播放；真题与音频版权归各自权利人，仅供个人学习，请勿商用或大规模传播。</p></div>" +
        '<span class="tag teal">在线原音 ' + (lib.total || 0) + " 条</span>" +
      "</div>" +
      '<div class="online-preview"><audio id="onlinePreview" controls preload="none" style="width:100%;max-width:520px"></audio>' +
        '<span class="tiny dim" id="onlinePreviewHint">点下方「试听」或套题页的播放按钮，在线播放整卷录音（需联网）。</span></div>' +
      body + "</div>";
  }

  function importOneFile(file) {
    return new Promise(function (resolve) {
      var max = (CET.audioStore && CET.audioStore.MAX_BYTES) || 30 * 1024 * 1024;
      if (file.size > max) {
        resolve({ kind: "fail", name: file.name, reason: "超过 30 MB（" + fmtSize(file.size) + "）" });
        return;
      }
      if (!CET.audioStore) {
        resolve({ kind: "fail", name: file.name, reason: "此浏览器不支持本地数据库（IndexedDB）" });
        return;
      }
      var p = parseAudioName(file.name);
      var cands = findTargets(p);
      var target = cands.length === 1 ? cands[0] : null;
      var reason = "";
      if (!target) {
        if (!p.year) reason = "文件名里没找到 4 位年份（如 2023）";
        else if (cands.length > 1) reason = "同一年月匹配到 " + cands.length + " 套，请手动选择";
        else reason = "没有匹配到 " + levelName(p.level) + " " + p.year +
          (p.month ? " 年 " + p.month + " 月" : " 年") + " 的套题";
      }
      var pid = "pending:" + Date.now() + ":" + Math.random().toString(36).slice(2, 8);
      var rec = {
        id: target ? target.id : pid, name: file.name, size: file.size, duration: 0,
        blob: file, at: Date.now(), pending: !target, reason: reason
      };
      CET.audioStore.put(rec).then(function () {
        if (target) {
          var overwrote = !!(audioURLs[target.id] || audioMeta[target.id]);
          if (audioURLs[target.id]) {
            try { URL.revokeObjectURL(audioURLs[target.id]); } catch (e) { /* 忽略 */ }
          }
          audioURLs[target.id] = URL.createObjectURL(file);
          audioMeta[target.id] = { name: file.name, size: file.size, duration: 0 };
          delete blobFailed[target.id];
          resolve({ kind: "ok", name: file.name, target: target, overwrote: overwrote });
        } else {
          pendingAudio.push({
            pid: pid, name: file.name, size: file.size, blob: file,
            reason: reason, at: rec.at
          });
          resolve({ kind: "unmatched", name: file.name, reason: reason });
        }
      }, function (err) {
        resolve({ kind: "fail", name: file.name, reason: quotaMessage(err) });
      });
    });
  }

  function startBatchImport(files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    if (batch.busy) { UI().toast("上一批还在导入，请稍候", "warn"); return; }
    if (!CET.audioStore) { UI().toast("此浏览器不支持本地数据库，无法批量导入", "error"); return; }
    batch.busy = true;
    var stat = { total: list.length, ok: 0, auto: 0, unmatched: 0, fail: 0 };
    var results = [];
    var i = 0;
    setBatchProgress("正在导入 0/" + list.length, "");
    function finish() {
      batch.busy = false;
      batch.last = { stat: stat, results: results };
      setBatchProgress("导入完成：成功 " + stat.ok + " / 共 " + stat.total, "ok");
      UI().toast("批量导入完成：成功 " + stat.ok + "，自动匹配 " + stat.auto +
        "，未匹配 " + stat.unmatched + "，失败 " + stat.fail, "success");
      CET.app.rerender();
    }
    function step() {
      if (i >= list.length) { finish(); return; }
      var f = list[i];
      setBatchProgress("正在导入 " + (i + 1) + "/" + list.length + "：" + f.name, "");
      importOneFile(f).then(function (r) {
        results.push(r);
        if (r.kind === "ok") { stat.ok += 1; stat.auto += 1; }
        else if (r.kind === "unmatched") { stat.ok += 1; stat.unmatched += 1; }
        else stat.fail += 1;
        i += 1;
        step();
      });
    }
    step();
  }

  function bindPendingAudio(pid, setId) {
    var item = null;
    pendingAudio.forEach(function (p) { if (p.pid === pid) item = p; });
    var set = setOf(setId);
    if (!item || !set) { UI().toast("请先选择要绑定的套题", "warn"); return; }
    if (!CET.audioStore) { UI().toast("此浏览器不支持本地数据库", "error"); return; }
    var overwrote = !!(audioURLs[setId] || audioMeta[setId]);
    CET.audioStore.put({
      id: setId, name: item.name, size: item.size, duration: 0,
      blob: item.blob, at: Date.now(), pending: false
    }).then(function () {
      return CET.audioStore.remove(pid);
    }).then(function () {
      if (audioURLs[setId]) {
        try { URL.revokeObjectURL(audioURLs[setId]); } catch (e) { /* 忽略 */ }
      }
      audioURLs[setId] = URL.createObjectURL(item.blob);
      audioMeta[setId] = { name: item.name, size: item.size, duration: 0 };
      delete blobFailed[setId];
      pendingAudio = pendingAudio.filter(function (p) { return p.pid !== pid; });
      UI().toast("已绑定到「" + set.title + "」" + (overwrote ? "，并覆盖了原有音频" : ""), "success");
      CET.app.rerender();
    }).catch(function (err) {
      UI().toast("绑定失败：" + quotaMessage(err), "error");
    });
  }

  function dropPendingAudio(pid) {
    if (!CET.audioStore) return;
    CET.audioStore.remove(pid).then(function () {
      pendingAudio = pendingAudio.filter(function (p) { return p.pid !== pid; });
      UI().toast("已忽略该音频", "warn");
      CET.app.rerender();
    }).catch(function () {
      UI().toast("移除失败，请刷新后重试", "error");
    });
  }

  function bindResourceLinks(root) {
    // 资源链接一律走浏览器原生 <a href target="_blank" rel="noopener noreferrer">，
    // 这里只清理历史遗留的 data-res 属性，绝不 preventDefault / window.open。
    root.querySelectorAll("[data-res]").forEach(function (a) {
      a.removeAttribute("data-res");
    });
  }

  function bindBatch(root) {
    var pick = root.querySelector("#batchPick");
    var input = root.querySelector("#batchFiles");
    if (pick && input) {
      pick.addEventListener("click", function () { input.click(); });
      input.addEventListener("change", function () {
        var files = input.files;
        startBatchImport(files);
        input.value = "";
      });
    }
    root.querySelectorAll("[data-bind]").forEach(function (b) {
      b.addEventListener("click", function () {
        var pid = b.getAttribute("data-bind");
        var sel = root.querySelector('[data-pending-select="' + pid + '"]');
        bindPendingAudio(pid, sel ? sel.value : "");
      });
    });
    root.querySelectorAll("[data-drop]").forEach(function (b) {
      b.addEventListener("click", function () { dropPendingAudio(b.getAttribute("data-drop")); });
    });
    root.querySelectorAll("[data-online-play]").forEach(function (b) {
      b.addEventListener("click", function () {
        var el = root.querySelector("#onlinePreview");
        var hintEl = root.querySelector("#onlinePreviewHint");
        if (!el) return;
        var url = b.getAttribute("data-online-play");
        el.src = url;
        var pr = el.play();
        if (pr && pr.catch) {
          pr.catch(function () {
            if (hintEl) {
              hintEl.textContent = "在线原音加载失败，可能网络或源站点已变更。";
              hintEl.className = "tiny br-bad";
            }
            UI().toast("在线原音加载失败，可能网络或源站点已变更", "error");
          });
        }
      });
    });
  }

  /* ---------------- 年份 → 级别 → 套次 → 题型 ---------------- */

  var YEARS = [];
  for (var y0 = 2020; y0 <= 2026; y0++) YEARS.push(y0);
  var TYPE_LIST = ["短对话", "长对话", "短文", "新闻", "讲座"];
  var examIndex = null;

  // 把「在线原音 50 条」与「有原文的 10 套」合并成统一的套次索引
  // 同级同年月套次会重复（如四级与六级都有 2020_09_1），所以唯一键带上级别
  function buildExamIndex() {
    var lib = CET.data.listeningAudioOnline || {};
    var idx = {};
    Object.keys(lib.matched || {}).forEach(function (sid) {
      var it = lib.matched[sid];
      if (!it) return;
      var uid = it.level + ":" + it.exam;
      var ms = setOf(sid);
      idx[uid] = { exam: uid, item: it, setId: sid, set: ms, key: sid,
        local: !!(ms && ms.audio && isLocalAudio(ms.audio)) };
    });
    (lib.unmatched || []).forEach(function (it) {
      if (!it) return;
      var uid = it.level + ":" + it.exam;
      if (idx[uid]) return;
      idx[uid] = { exam: uid, item: it, setId: null, set: null, key: "exam:" + uid,
        local: !!(it.local && isLocalAudio(it.local)) };
    });
    // 2025.12 本地原音样板优先覆盖同名在线条目
    (CET.data.listening2025 || []).forEach(function (set) {
      var uid = set.level + ":" + set.exam;
      idx[uid] = {
        exam: uid,
        item: {
          level: set.level, exam: set.exam, year: set.year, month: set.month, set: set.set,
          title: set.title, url: set.audio
        },
        setId: set.id, set: set, key: "local:" + uid, local: true
      };
    });
    // 补全逐句原文的套题（listening-extra），覆盖对应在线条目
    (CET.data.listeningExtra || []).forEach(function (set) {
      var uid = set.level + ":" + set.exam;
      idx[uid] = {
        exam: uid,
        item: {
          level: set.level, exam: set.exam, year: set.year, month: set.month, set: set.set,
          title: set.title, url: set.audio
        },
        setId: set.id, set: set, key: "extra:" + uid, local: true
      };
    });
    return idx;
  }

  function examEntry(exam) {
    if (!examIndex) examIndex = buildExamIndex();
    return examIndex[exam] || null;
  }

  function examList() {
    if (!examIndex) examIndex = buildExamIndex();
    return Object.keys(examIndex).map(function (k) { return examIndex[k]; })
      .sort(function (a, b) {
        if (a.item.year !== b.item.year) return a.item.year - b.item.year;
        if (a.item.level !== b.item.level) return a.item.level === "CET4" ? -1 : 1;
        if (a.item.month !== b.item.month) return a.item.month - b.item.month;
        return a.item.set - b.item.set;
      });
  }

  function examLabel(item) {
    return item.year + "年" + item.month + "月 · 第" + item.set + "套";
  }

  function matchesType(entry, type) {
    if (type === "ALL") return true;
    if (!entry.set) return false;
    return entry.set.type === type;
  }

  function examCardHtml(entry) {
    var set = entry.set;
    var item = entry.item;
    var tags = levelTag(item.level) +
      '<span class="tag teal">' + (entry.local ? "真题原音（本地）" : "有原音") + '</span>' +
      (set && (set.lines || []).length ? '<span class="tag accent">有原文</span>' : '<span class="tag">暂无原文</span>') +
      (set ? '<span class="tag">' + UI().esc(set.type) + "</span>" : '<span class="tag">题型暂无</span>');
    var meta = set
      ? "<span>整卷原音 1 段</span><span>原文 " + (set.lines || []).length + " 句</span><span>" +
        (set.questions || []).length + " 题</span>" +
        (entry.local ? "<span>本地 mp3</span>" : "")
      : "<span>整卷原音 1 段</span><span>题目暂无</span><span>原文暂无</span>";
    return '<div class="card flat exam-card" data-exam="' + entry.exam + '">' +
      '<div class="exam-top">' + tags + "</div>" +
      "<h3>" + UI().esc(examLabel(item)) + "</h3>" +
      '<p class="set-source">' + (set
        ? UI().esc(set.title) + " · " + UI().esc(set.source || "")
        : "暂无题目文本，仅提供整卷原音") + "</p>" +
      '<div class="set-meta">' + meta + "</div>" +
      '<div class="exam-actions">' +
        '<button class="btn sm primary" type="button" data-full="' + entry.exam + '">完整版</button>' +
        '<button class="btn sm ghost" type="button" data-intensive="' + entry.exam + '">精听版</button>' +
      "</div></div>";
  }

  function renderGrid(root) {
    var entries = examList();
    var yearEntries = entries.filter(function (e) { return e.item.year === ui.year; });
    var list = yearEntries.filter(function (e) {
      return ui.level === "ALL" || e.item.level === ui.level;
    }).filter(function (e) { return matchesType(e, ui.type); });
    var yearText = yearEntries.filter(function (e) { return !!e.set; }).length;

    var cards = list.map(examCardHtml).join("");

    var yearChips = YEARS.map(function (y) {
      var has = entries.some(function (e) { return e.item.year === y; });
      return '<button class="chip year-chip' + (ui.year === y ? " active" : "") + '" data-year="' + y +
        '" type="button" title="' + (has ? "有在线原音" : "暂无原音，可导入") + '">' + y +
        (has ? "" : '<span class="year-none">无</span>') + "</button>";
    }).join("");

    var levelChips = '<div class="filter-chips" style="margin-top:8px">' +
      ["ALL", "CET4", "CET6"].map(function (k) {
        var label = { ALL: "全部级别", CET4: "四级 CET-4", CET6: "六级 CET-6" }[k];
        return '<button class="chip' + (ui.level === k ? " active" : "") + '" data-lv="' + k + '" type="button">' +
          label + "</button>";
      }).join("") +
      '<span class="spacer"></span><span class="tiny dim">共 ' + list.length + " / " + entries.length + " 套</span></div>";

    var typeChips = '<div class="filter-chips" style="margin-top:8px">' +
      ["ALL"].concat(TYPE_LIST).map(function (t) {
        return '<button class="chip' + (ui.type === t ? " active" : "") + '" data-type="' + t + '" type="button">' +
          (t === "ALL" ? "全部题型" : t) + "</button>";
      }).join("") +
      '<span class="spacer"></span><span class="tiny dim">题型筛选只对有原文的套题生效</span></div>';

    var sumText = "年份可选 2020–2026；";
    if (yearEntries.length) {
      sumText += ui.year + " 年：在线原音 " + yearEntries.length + " 套 · 有原文 " + yearText + " 套 · 当前显示 " + list.length + " 套";
    } else {
      sumText += ui.year + " 年：暂无真题，可导入";
    }

    var emptyHtml = "";
    if (!yearEntries.length) {
      emptyHtml = '<div class="card placeholder-card">' +
        '<div class="exam-top"><span class="tag">' + ui.year + ' 年</span><span class="tag">暂无真题，可导入</span></div>' +
        "<h3>" + ui.year + " 年暂无真题</h3>" +
        '<p class="muted">在线真题原音已收录 2020–2025 年，2026 年暂未收录。可以粘贴自己的音频直链，或批量导入本地 mp3 / m4a / wav；导入后在对应套题页选择来源。</p>' +
        '<div class="exam-actions"><button class="btn sm primary" type="button" id="goImport">去导入 / 粘贴直链</button></div>' +
      "</div>";
    } else if (!list.length) {
      emptyHtml = '<div class="card placeholder-card">' +
        '<div class="exam-top"><span class="tag">' + ui.year + ' 年</span><span class="tag">当前筛选无结果</span></div>' +
        "<h3>该筛选下没有套题</h3>" +
        '<p class="muted">切换级别或题型试试。无原文的套题只提供整卷原音，不参与题型筛选；选「全部题型」可以看到它们。</p>' +
      "</div>";
    }

    var batchHtml = '<div class="card batch-card" id="batchCard">' +
      '<div class="row between wrap" style="gap:10px">' +
        '<div><h3 style="font-size:15px">批量导入音频</h3>' +
          '<p class="tiny dim">一次选择多个 mp3 / m4a / wav（任意音频），按文件名自动匹配年份 + 月份 + 级别。' +
          "例：2023年6月四级.mp3、2023-06-CET4.mp3、2021.6 cet6。文件只保存在本机，不会上传。</p></div>" +
        '<span class="tag teal">本机处理</span>' +
      "</div>" +
      '<div class="batch-actions">' +
        '<button class="btn sm primary" id="batchPick" type="button">选择多个音频</button>' +
        '<input type="file" id="batchFiles" accept="audio/*,.mp3,.m4a,.wav,.ogg" multiple hidden />' +
        '<span class="tiny batch-progress" id="batchProgress">' + (batch.busy ? "正在导入…" : "支持 mp3 / m4a / wav，单个不超过 30 MB") + "</span>" +
      "</div>" +
      batchResultsHtml() + pendingHtml() +
    "</div>";

    var sourceNote = '<div class="source-line">音频来源：' +
      '<a href="https://couldyyy9.github.io/cet-website/" target="_blank" rel="noopener noreferrer">Couldyyy9/cet-website 真题库</a>' +
      "（MIT 许可仅覆盖源代码；真题与音频版权归各自权利人，仅供个人学习，请勿商用或大规模传播）· 在线原音需联网，2025.12 四套为本地原音</div>";

    root.innerHTML = '<div class="view-enter">' + sourceNote +
      '<div class="card" style="margin-bottom:16px">' +
        '<div class="row between wrap" style="gap:10px;margin-bottom:10px">' +
          '<div><h3 style="font-size:15px">听力真题 · 按年份</h3>' +
          '<p class="tiny dim">先选年份，再选级别与套次；每套提供「完整版」与「精听版」两个入口。</p></div>' +
          '<span class="tag teal">在线原音 ' + ((CET.data.listeningAudioOnline || {}).total || 0) + " 套 · 本地原音 " + ((CET.data.listening2025 || []).length + (CET.data.listeningExtra || []).length) + " 套</span>" +
        "</div>" +
        '<div class="filter-chips" id="yearChips">' + yearChips + "</div>" +
        levelChips + typeChips +
        '<p class="tiny dim grid-sum">' + UI().esc(sumText) + "</p>" +
        '<p class="tiny dim" style="margin-top:6px;line-height:1.6">全部套题均已接入<b>本地真题原音</b>（离线可播），并配有逐句原文与译文，可直接进入精听版逐句循环与倍速。原文来自第三方整理，个别句界可能有误。</p>' +
      "</div>" +
      '<div class="grid grid-auto" style="margin-top:16px">' + (emptyHtml || cards) + "</div>" +
      '<details class="fold" id="toolsFold"' + (batch.last || pendingAudio.length ? " open" : "") + ">" +
        "<summary>批量导入与本地音频库（可选，不影响上面的练习）</summary>" +
        '<div class="fold-body tools-body">' +
          '<p class="tiny dim" style="margin:0">批量导入会按文件名自动匹配到有原文的套题；其他套题请在套题页粘贴直链或导入。</p>' +
          batchHtml + builtinLibHtml() +
        "</div></details>" +
    "</div>";

    root.querySelectorAll("[data-year]").forEach(function (b) {
      b.addEventListener("click", function () {
        ui.year = parseInt(b.getAttribute("data-year"), 10);
        CET.app.rerender();
      });
    });

    root.querySelectorAll("[data-lv]").forEach(function (b) {
      b.addEventListener("click", function () {
        ui.level = b.getAttribute("data-lv");
        CET.app.rerender();
      });
    });

    root.querySelectorAll("[data-type]").forEach(function (b) {
      b.addEventListener("click", function () {
        ui.type = b.getAttribute("data-type");
        CET.app.rerender();
      });
    });

    function openExam(exam, mode) {
      var entry = examEntry(exam);
      if (!entry) return;
      stopAll();
      ui.exam = exam;
      ui.mode = mode;
      ui.setId = entry.setId || null;
      player.idx = -1;
      player.playing = false;
      player.auto = true;
      player.loop = mode === "intensive";
      loopLine = -1;
      passLoop = -1;
      draft = {};
      revealed = false;
      CET.app.rerender();
    }

    root.querySelectorAll("[data-full]").forEach(function (b) {
      b.addEventListener("click", function () { openExam(b.getAttribute("data-full"), "full"); });
    });

    root.querySelectorAll("[data-intensive]").forEach(function (b) {
      b.addEventListener("click", function () { openExam(b.getAttribute("data-intensive"), "intensive"); });
    });

    var goImport = root.querySelector("#goImport");
    if (goImport) {
      goImport.addEventListener("click", function () {
        var fold = root.querySelector("#toolsFold");
        if (!fold) return;
        fold.open = true;
        if (fold.scrollIntoView) {
          try { fold.scrollIntoView({ block: "start", behavior: "smooth" }); } catch (e) { /* 忽略 */ }
        }
      });
    }

    bindCopyButtons(root);
    bindResourceLinks(root);
    bindBatch(root);
  }

  // 只给「复制链接」按钮绑事件，绝不拦截资源链接的默认跳转
  function bindCopyButtons(root) {
    root.querySelectorAll("[data-copy]").forEach(function (b) {
      b.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        copyText(b.getAttribute("data-copy") || "", b);
      });
    });
  }

  /* ---------------- 详情页 ---------------- */

  function answerCounts(set) {
    var s = CET.store.state;
    var answered = 0, right = 0;
    (set.questions || []).forEach(function (_, qi) {
      var r = s.listening.answers[set.id + "-q" + qi];
      if (r) { answered += 1; if (r.ok) right += 1; }
    });
    return { answered: answered, right: right };
  }

  function submitAnswers(set) {
    var s = CET.store.state;
    var picked = 0, correctNow = 0;
    (set.questions || []).forEach(function (q, qi) {
      var key = set.id + "-q" + qi;
      if (s.listening.answers[key]) return;
      var sel = draft[qi];
      if (typeof sel !== "number") return;
      picked += 1;
      var ok = sel === q.answer;
      s.listening.answers[key] = { sel: sel, ok: ok };
      if (ok) {
        correctNow += 1;
        CET.store.addPoints(6, "listening", "听力答题 · " + set.title);
      }
    });
    if (!picked) {
      UI().toast("先点选答案，再提交", "warn");
      return;
    }
    var c = answerCounts(set);
    if (c.answered >= (set.questions || []).length && s.listening.setsDone.indexOf(set.id) === -1) {
      s.listening.setsDone.push(set.id);
      CET.store.addPoints(10, "listening", "完成听力套题 · " + set.title);
      UI().toast("本套已完成，额外 +10 分", "success", correctNow * 6 + 10);
    } else {
      UI().toast("已提交，本次 " + correctNow + " 题正确", correctNow ? "success" : "error", correctNow * 6);
    }
    CET.store.save();
    draft = {};
    stopAll();
    CET.app.rerender();
    CET.app.refreshChrome();
  }

  function renderDetail(root, set) {
    var s = CET.store.state;
    var counts = answerCounts(set);
    var letters = ["A", "B", "C", "D"];
    var total = (set.questions || []).length;

    /* 播放来源优先级：音频直链 > 在线真题原音 > 本地导入 > 内置音频 > 语音合成 */
    var link = getLink(set);
    var blobUrl = audioURLs[set.id] || "";
    var online = onlineFor(set);
    var builtin = builtinFor(set);
    var linkBlocked = !!linkFailed[set.id];
    var blobBlocked = !!blobFailed[set.id];
    var onlineBlocked = !!linkFailed["online:" + set.id];
    var builtinBlocked = !!linkFailed["builtin:" + set.id];
    var mode = "tts";
    var audioSrc = "";
    var srcLabel = "语音合成";
    if (link && !linkBlocked) { mode = "link"; srcLabel = "原音链接"; audioSrc = link; }
    // 本地真题原音优先于在线引用：assets/audio/<年份>/ 可离线播放
    else if (builtin && !builtinBlocked) {
      mode = "builtin";
      srcLabel = isLocalAudio(builtin) ? "真题原音（本地）" : "内置原音";
      audioSrc = builtin;
    }
    else if (online && !onlineBlocked) { mode = "online"; srcLabel = "在线真题原音"; audioSrc = online.url; }
    else if (blobUrl && !blobBlocked) { mode = "blob"; srcLabel = "本地导入"; audioSrc = blobUrl; }
    sourceMode = mode;
    var isOrig = mode !== "tts";

    var meta = audioMeta[set.id] || null;
    var badge = '<span class="src-badge ' + mode + '" id="srcBadge">当前来源：' + srcLabel + "</span>";
    var srcDetail = mode === "link"
      ? "站外直链：" + link
      : mode === "online"
        ? "在线原音：" + online.url + "（需联网，来自 Couldyyy9/cet-website）"
        : mode === "blob"
          ? "本地文件：" + (meta && meta.name ? meta.name : "已导入") +
            (meta && meta.size ? " · " + fmtSize(meta.size) : "") +
            (meta && meta.duration ? " · " + fmtTime(meta.duration) : "")
          : mode === "builtin"
            ? "内置原音：" + builtin
            : "浏览器语音合成（英音 en-GB 优先，非官方原音）";

    var hint0, hintTone = "";
    if (linkBlocked && !online && !blobUrl && !builtin) {
      hintTone = "bad";
      hint0 = "该地址不允许站外播放（跨域或 403），请下载音频后点「导入本地音频」；当前已回退到语音合成。";
    } else if (linkBlocked) {
      hintTone = "bad";
      hint0 = "该地址不允许站外播放（跨域或 403），请下载音频后点「导入本地音频」；已回退到" +
        (online && !onlineBlocked ? "在线真题原音。" : blobUrl && !blobBlocked ? "本地导入的音频。"
          : builtin ? "内置原音。" : "语音合成。");
    } else if (onlineBlocked) {
      hintTone = "bad";
      hint0 = "在线原音加载失败，可能网络或源站点已变更；已回退到" +
        (blobUrl && !blobBlocked ? "本地导入。" : builtin ? "内置原音。" : "语音合成。") + "（在线原音需联网）";
    } else if (blobBlocked && builtin) {
      hintTone = "bad";
      hint0 = "本地导入的音频无法播放（格式不受支持），已回退到内置原音。";
    } else if (blobBlocked) {
      hintTone = "bad";
      hint0 = "本地导入的音频无法播放（格式不受支持），已回退到语音合成。";
    } else if (builtinBlocked) {
      hintTone = "bad";
      hint0 = "内置音频文件无法播放（可能缺失或格式不受支持），已回退到语音合成。";
    } else if (isOrig) {
      hint0 = mode === "online"
        ? "在线播放整卷真题录音（需联网，暂停/进度可用）；整卷无法逐句切分，逐句按钮已置灰，题目照常作答。"
        : "点圆形按钮播放整段原音；整段音频无法逐句切分，逐句按钮已置灰，题目照常可作答。";
    } else {
      hint0 = "点圆形按钮开始；若没有声音，这里会明确提示原因。";
    }

    var importStatus = meta && blobUrl
      ? "已导入：" + (meta.name || "本地音频") +
        (meta.size ? " · " + fmtSize(meta.size) : "") + "（保存在本机，刷新后自动恢复）"
      : "尚未导入本地音频。";

    var questionsHtml = (set.questions || []).map(function (q, qi) {
      var prev = s.listening.answers[set.id + "-q" + qi];
      var showAns = !!prev || revealed;
      var sel = prev ? prev.sel : draft[qi];
      var opts = (q.options || []).map(function (o, oi) {
        var cls = "option";
        var mark = "";
        if (prev) {
          if (oi === q.answer) { cls += " correct"; mark = '<span class="mark ok">正确答案</span>'; }
          else if (oi === prev.sel) { cls += " wrong"; mark = '<span class="mark no">你的选择</span>'; }
        } else if (revealed) {
          if (oi === q.answer) { cls += " correct"; mark = '<span class="mark ok">正确答案</span>'; }
        } else if (oi === sel) {
          cls += " selected";
        }
        return '<button class="' + cls + '" type="button" data-q="' + qi + '" data-opt="' + oi + '"' +
          (showAns ? " disabled" : "") +
          ' aria-pressed="' + (oi === sel ? "true" : "false") + '">' +
          '<span class="letter">' + letters[oi] + "</span>" +
          '<span class="opt-text">' + UI().esc(o) + "</span>" + mark +
        "</button>";
      }).join("");

      var exp = "";
      if (prev) {
        exp = '<div class="explain ' + (prev.ok ? "ok" : "bad") + '">' +
          '<div class="verdict ' + (prev.ok ? "ok" : "bad") + '">' +
            (prev.ok ? "✓ 回答正确" : "✗ 回答错误") +
            "　正确答案：" + letters[q.answer] + "</div>" +
          UI().esc(q.explain || "—") + "</div>";
      } else if (revealed) {
        exp = '<div class="explain">' +
          '<div class="verdict">正确答案：' + letters[q.answer] + "</div>" +
          UI().esc(q.explain || "—") + "</div>";
      }

      var groupHead = "";
      if (qi === 0 || (q.group || "") !== (set.questions[qi - 1].group || "")) {
        groupHead = '<div class="q-group"><span class="tag">' + UI().esc(q.section || "听力") + "</span>" +
          '<span class="tiny dim">' + UI().esc(q.group || "") + "</span></div>";
      }

      return groupHead + '<div class="q-card" data-qcard="' + qi + '">' +
        '<div class="q-head"><span class="tag accent">Q' + (qi + 1) + "</span>" +
          '<p class="q-stem">' + UI().esc(q.q || "（题干缺失）") + "</p></div>" +
        '<div class="options">' + opts + "</div>" + exp +
      "</div>";
    }).join("");

    var linesHtml = (set.lines || []).map(function (line, i) {
      var title = isOrig ? "原音是整段音频，无法逐句切分" : "播放本句";
      return '<div class="line' + (isOrig ? " disabled" : "") + '" data-line="' + i + '" role="button" tabindex="' +
        (isOrig ? "-1" : "0") + '" title="' + title + '">' +
        '<span class="sp">' + UI().esc(line.sp) + "</span>" +
        '<span class="txt">' + UI().esc(line.en) + '<span class="cn">' + UI().esc(line.cn) + "</span></span>" +
        '<button class="play-mini" data-line-play="' + i + '" type="button" title="' + title + '"' +
          (isOrig ? " disabled" : "") + ">" + SPEAK_SM + "</button>" +
      "</div>";
    }).join("");

    var audioEl = isOrig
      ? '<audio id="origAudio" controls preload="metadata" playsinline src="' + UI().esc(audioSrc) +
        '" style="width:100%;margin-top:12px"></audio>'
      : "";

    var scriptHtml = (set.lines || []).length
      ? '<details class="fold" id="scriptFold">' +
          '<summary>原文（' + set.lines.length + ' 句，点击展开）</summary>' +
          '<div class="fold-body"><div class="transcript" id="transcript">' + linesHtml + "</div>" +
          '<p class="tiny dim" style="padding:0 6px 4px">' +
            (isOrig ? "当前使用整段原音，逐句按钮不可用；可拖动音频进度条定位。" : "点任意句子可单句重听。") +
          "</p>" +
          (set.transcriptNote
            ? '<p class="tiny dim" style="padding:0 6px 8px">' + UI().esc(set.transcriptNote) + "</p>"
            : "") +
          "</div>" +
        "</details>"
      : '<div class="card" style="margin-top:16px">' +
          '<h3 style="font-size:15px">听力原文</h3>' +
          '<p class="tiny dim" style="margin-top:4px">题库（Couldyyy9/cet-website）未提供本套听力原文与中文译文；本地解析 PDF 为扫描件，本版未内置逐字稿。可在「精听版」跟听原音。</p>' +
        "</div>";

    root.innerHTML = '<div class="view-enter">' +
      '<div class="row" style="margin-bottom:12px;gap:10px;flex-wrap:wrap">' +
        '<button class="btn sm ghost" id="backSets" type="button">← 返回年份列表</button>' +
        '<div class="spacer"></div>' + levelTag(set.level) +
        '<span class="tag accent">完整版</span>' +
        '<span class="tag">' + UI().esc(set.type) + "</span>" +
        (online || (set && set.audio) ? '<button class="btn sm" id="toIntensive" type="button">精听版 →</button>' : "") +
      "</div>" +

      '<div class="card">' +
        '<div class="row between wrap" style="gap:10px;margin-bottom:6px">' +
          '<h2 class="listen-title">' + UI().esc(set.title) + "</h2>" +
          '<span class="tag ' + (counts.answered >= total && total ? "success" : "") + '">' +
            "答对 " + counts.right + " / " + total + "</span>" +
        "</div>" +
        '<p class="set-source">' + (online ? UI().esc(examLabel(online)) + " · " : "") +
          UI().esc(set.source || "历年真题整理") + "</p>" +
        '<p class="muted small listen-intro">' + UI().esc(set.intro) + "</p>" +

        '<div class="player">' +
          '<div class="row between wrap" style="gap:8px;margin-bottom:10px">' +
            badge + '<span class="tiny dim listen-src-detail">' + UI().esc(srcDetail) + "</span>" +
          "</div>" +
          '<div class="player-top">' +
            '<button class="player-big" id="playBig" type="button" aria-label="播放">' +
              (player.playing ? PAUSE_ICO : PLAY_ICO) + "</button>" +
            '<div class="player-info"><strong id="playerState">' +
              (player.playing ? (isOrig ? "原音播放中" : "播放中") : player.idx >= 0 ? "已暂停" : isOrig ? "播放原音" : "播放全文") + "</strong>" +
              '<span id="playerStatus">' +
                (player.idx >= 0 ? "第 " + (player.idx + 1) + " / " + (set.lines || []).length + " 句" : "未开始") +
              "</span></div>" +
            '<div class="spacer"></div>' +
            '<div class="rate-slider"><span>语速 <b id="rateVal">' + player.rate.toFixed(2) + "x</b></span>" +
              '<input type="range" id="rateRange" min="50" max="130" step="5" value="' +
                Math.round(player.rate * 100) + '" aria-label="语速" /></div>' +
          "</div>" +
          '<div class="row wrap" style="gap:8px">' +
            '<button class="btn sm ghost" id="prevLine" type="button"' + (isOrig ? " disabled" : "") + ">上一句</button>" +
            '<button class="btn sm ghost" id="nextLine" type="button"' + (isOrig ? " disabled" : "") + ">下一句</button>" +
            '<button class="chip' + (player.auto ? " active" : "") + '" id="autoBtn" type="button"' + (isOrig ? " disabled" : "") + ">连续播放</button>" +
          "</div>" +
          '<div class="bar thin" style="margin-top:12px"><i id="lineBar" style="width:0%"></i></div>' +
          '<p class="play-hint' + (hintTone ? " " + hintTone : "") + '" id="playHint">' + UI().esc(hint0) + "</p>" +
          audioEl +
        "</div>" +
      "</div>" +

      '<div class="card" style="margin-top:16px">' +
        '<div class="row between wrap" style="gap:8px;margin-bottom:4px">' +
          '<h3 style="font-size:15px">题目与选项</h3>' +
          '<span class="tiny dim">每题 6 分 · 提交后显示对错与解析</span>' +
        "</div>" +
        questionsHtml +
        '<div class="quiz-actions">' +
          '<button class="btn primary" id="submitAnswers" type="button"' +
            (counts.answered >= total || revealed ? " disabled" : "") + ">提交答案</button>" +
          '<button class="btn ghost" id="revealAnswers" type="button"' +
            (revealed ? " disabled" : "") + ">查看答案</button>" +
          '<span class="tiny dim" id="quizHint">' +
            (revealed ? "已显示答案，本套不再计分" : "选好每题后点提交") + "</span>" +
        "</div>" +
      "</div>" +

      scriptHtml +

      '<details class="fold" id="audioFold">' +
        "<summary>音频来源：直链 / 本地导入（可选）</summary>" +
        '<div class="fold-body">' +
          '<div class="audio-note"><span>i</span><div>' +
            (isLocalAudio(set.audio)
              ? "本套使用<b>本地真题原音</b>（assets/audio，离线可播），无需联网。也可粘贴自己的音频直链或导入本地 mp3 覆盖。"
              : "未内置官方音频。可粘贴自己的音频 http(s) 直链（保存后刷新保留），也可导入本地 mp3/m4a/wav（保存在本机 IndexedDB，刷新自动恢复）。都没有时使用浏览器语音合成。") +
          "</div></div>" +

          '<div class="audio-block">' +
            '<div class="audio-block-head"><b>音频直链</b><span class="tiny dim">优先级最高</span></div>' +
            '<div class="link-form">' +
              '<input type="url" id="linkInput" placeholder="https://example.com/lesson.mp3" value="' +
                UI().esc(link) + '" aria-label="音频直链" />' +
              '<button class="btn sm primary" id="saveLink" type="button">保存直链</button>' +
              '<button class="btn sm ghost" id="clearLink" type="button"' + (link ? "" : " disabled") + ">移除直链</button>" +
            "</div>" +
            (link
              ? '<div class="res-foot"><span class="res-url">' + UI().esc(link) + "</span>" +
                '<button class="res-copy" type="button" data-copy="' + UI().esc(link) + '">复制链接</button></div>' +
                (linkBlocked ? '<p class="tiny" style="color:var(--danger);margin:6px 0 0">该直链已被判定不可播放，当前已回退。</p>' : "")
              : '<p class="tiny dim" style="margin:6px 0 0">只支持 http(s) 的音频文件地址（mp3 / m4a / wav 等）。</p>') +
          "</div>" +

          '<div class="audio-block">' +
            '<div class="audio-block-head"><b>本地导入</b><span class="tiny dim">' + importStatus + "</span></div>" +
            '<div class="import-row">' +
              '<button class="btn sm" id="importAudio" type="button">导入本地音频</button>' +
              '<button class="btn sm ghost" id="clearAudio" type="button"' +
                (blobUrl ? "" : " disabled") + ">移除导入</button>" +
              '<span class="tiny dim">支持 mp3 / m4a / wav，单个不超过 30 MB</span>' +
              '<input type="file" id="audioFile" accept="audio/*,.mp3,.m4a,.wav,.ogg" hidden />' +
            "</div>" +
            (blobBlocked ? '<p class="tiny" style="color:var(--danger);margin:6px 0 0">这个本地文件无法播放，建议换一个 mp3 再导入。</p>' : "") +
          "</div>" +
        "</div></details>" +
    "</div>";

    bindCopyButtons(root);

    /* 返回年份列表 */
    root.querySelector("#backSets").addEventListener("click", function () {
      stopAll();
      ui.setId = null;
      ui.exam = null;
      ui.mode = null;
      draft = {};
      revealed = false;
      CET.app.rerender();
    });

    var toInt = root.querySelector("#toIntensive");
    if (toInt) {
      toInt.addEventListener("click", function () {
        stopAll();
        ui.mode = "intensive";
        player.idx = -1;
        player.playing = false;
        player.auto = true;
        player.loop = true;
        draft = {};
        revealed = false;
        CET.app.rerender();
      });
    }

    /* 原音播放失败：明确提示并回退 */
    function origFail(reason) {
      var msg;
      if (mode === "link") {
        linkFailed[set.id] = true;
        msg = "该地址不允许站外播放（跨域被拒或不是音频文件），请下载后用「导入本地音频」；已回退到" +
          (online && !onlineBlocked ? "在线真题原音。" : blobUrl && !blobBlocked ? "本地导入。"
            : builtin ? "内置原音。" : "语音合成。");
      } else if (mode === "online") {
        linkFailed["online:" + set.id] = true;
        msg = "在线原音加载失败，可能网络或源站点已变更；已回退到" +
          (blobUrl && !blobBlocked ? "本地导入。" : builtin ? "内置原音。" : "语音合成。");
      } else if (mode === "blob") {
        blobFailed[set.id] = true;
        msg = "本地音频无法播放（" + (reason || "格式不受支持") + "），已回退到" +
          (builtin ? "内置原音。" : "语音合成。");
      } else {
        linkFailed["builtin:" + set.id] = true;
        msg = "内置原音无法播放（" + (reason || "文件缺失或格式不受支持") + "），已回退到语音合成。";
      }
      stopAll();
      setHint(msg, "bad");
      UI().toast(msg, "error");
      CET.app.rerender();
    }

    var origEl = root.querySelector("#origAudio");
    if (origEl) {
      origEl.addEventListener("play", function () {
        player.playing = true;
        updatePlayBtn();
        setHint(mode === "link" ? "正在播放站外直链原音…"
          : mode === "online" ? "正在播放在线真题原音（需联网）…"
          : mode === "blob" ? "正在播放本地导入音频…" : "正在播放内置原音…", "ok");
      });
      origEl.addEventListener("pause", function () {
        if (origEl.ended) return;
        player.playing = false;
        updatePlayBtn();
      });
      origEl.addEventListener("ended", function () {
        // 最后一句循环时，句尾可能正好是音频末尾导致 timeupdate 来不及跳回，这里兜底
        if (loopLine >= 0) {
          markInternalSeek();
          var lt = lineTiming(loopLine);
          if (isFinite(lt.start)) {
            try { origEl.currentTime = lt.start; } catch (e) { /* 忽略 */ }
            player.playing = true;
            updatePlayBtn();
            var pr3 = origEl.play();
            if (pr3 && pr3.catch) { pr3.catch(function () { /* 忽略 */ }); }
            return;
          }
        }
        player.playing = false;
        updatePlayBtn();
        setHint("原音播放完毕", "ok");
      });
      origEl.addEventListener("error", function () {
        origFail("链接失效或格式不支持");
      });
    }

    function playOriginal() {
      if (!origEl) return;
      UI().stopSpeak();
      origEl.playbackRate = Math.max(0.6, Math.min(1.3, player.rate));
      var p = origEl.play();
      if (p && p.then) {
        p.then(function () {
          player.playing = true;
          updatePlayBtn();
        }).catch(function (err) {
          var name = err && err.name;
          if (name === "NotAllowedError") {
            player.playing = false;
            updatePlayBtn();
            setHint("浏览器拦截了播放，请再点一次圆形播放按钮", "bad");
            UI().toast("浏览器拦截了播放，请再点一次播放按钮", "warn");
            return;
          }
          if (name === "AbortError") return;
          origFail(name === "NotSupportedError" ? "格式不受支持" : "播放失败");
        });
      }
    }

    /* 播放控制 */
    root.querySelector("#playBig").addEventListener("click", function () {
      if (player.playing) {
        if (isOrig && origEl) {
          origEl.pause();
          player.playing = false;
          updatePlayBtn();
          setHint("已暂停，再点播放继续", "");
        } else {
          pausePlay();
        }
        return;
      }
      if (isOrig) playOriginal();
      else playLine(player.idx >= 0 ? player.idx : 0);
    });

    root.querySelector("#prevLine").addEventListener("click", function () {
      if (isOrig) { setHint("当前是整段原音，不能逐句切换；请拖动音频进度条", "warn"); return; }
      var i = player.idx < 0 ? 0 : player.idx - 1;
      playLine(i < 0 ? 0 : i);
    });

    root.querySelector("#nextLine").addEventListener("click", function () {
      if (isOrig) { setHint("当前是整段原音，不能逐句切换；请拖动音频进度条", "warn"); return; }
      var i = player.idx < 0 ? 0 : player.idx + 1;
      var last = (set.lines || []).length - 1;
      playLine(i > last ? last : i);
    });

    root.querySelector("#autoBtn").addEventListener("click", function () {
      if (isOrig) { setHint("整段原音不支持连续逐句播放", "warn"); return; }
      player.auto = !player.auto;
      root.querySelector("#autoBtn").classList.toggle("active", player.auto);
      setHint(player.auto ? "连续播放已开启" : "连续播放已关闭，只读当前句", "");
    });

    root.querySelector("#rateRange").addEventListener("input", function (e) {
      player.rate = parseInt(e.target.value, 10) / 100;
      var val = root.querySelector("#rateVal");
      if (val) val.textContent = player.rate.toFixed(2) + "x";
      if (origEl) origEl.playbackRate = Math.max(0.5, Math.min(1.3, player.rate));
      setHint("语速已调为 " + player.rate.toFixed(2) + "x" + (isOrig ? "，已应用到原音" : "，下一句生效"), "");
    });

    /* 原文单句播放 */
    function playFromNode(el) {
      if (isOrig) {
        setHint("当前是整段原音，逐句按钮已置灰；可用上方音频进度条定位", "warn");
        return;
      }
      var i = parseInt(el.getAttribute("data-line") || el.getAttribute("data-line-play"), 10);
      if (isNaN(i)) return;
      playLine(i);
    }
    root.querySelectorAll("[data-line]").forEach(function (el) {
      el.addEventListener("click", function () { playFromNode(el); });
      el.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); playFromNode(el); }
      });
    });
    root.querySelectorAll("[data-line-play]").forEach(function (b) {
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        if (b.disabled) return;
        playFromNode(b);
      });
    });

    /* 选项选择 */
    root.querySelectorAll("[data-opt]").forEach(function (b) {
      b.addEventListener("click", function () {
        if (b.disabled || revealed) return;
        var qi = parseInt(b.getAttribute("data-q"), 10);
        var oi = parseInt(b.getAttribute("data-opt"), 10);
        if (s.listening.answers[set.id + "-q" + qi]) return;
        draft[qi] = oi;
        var card = root.querySelector('[data-qcard="' + qi + '"]');
        if (card) {
          card.querySelectorAll(".option").forEach(function (o) {
            var on = parseInt(o.getAttribute("data-opt"), 10) === oi;
            o.classList.toggle("selected", on);
            o.setAttribute("aria-pressed", on ? "true" : "false");
          });
        }
      });
    });

    root.querySelector("#submitAnswers").addEventListener("click", function () {
      submitAnswers(set);
    });

    root.querySelector("#revealAnswers").addEventListener("click", function () {
      revealed = true;
      stopAll();
      CET.app.rerender();
      UI().toast("已显示答案与解析，本套不计分", "warn");
    });

    /* 音频直链保存 / 移除 */
    var linkInput = root.querySelector("#linkInput");
    root.querySelector("#saveLink").addEventListener("click", function () {
      var raw = (linkInput && linkInput.value ? linkInput.value : "").trim();
      if (!raw) { UI().toast("请先粘贴音频 http(s) 直链", "warn"); return; }
      if (!/^https?:\/\//i.test(raw)) { UI().toast("只支持 http(s) 开头、指向音频文件的直链", "warn"); return; }
      if (!/\.(mp3|m4a|wav|ogg|aac|flac|mp4|webm)(\?|#|$)/i.test(raw)) {
        UI().toast("这个地址看起来不是音频文件，仍可保存，但可能无法播放", "warn");
      }
      setLink(set, raw);
      delete linkFailed[set.id];
      stopAll();
      CET.app.rerender();
      UI().toast("已保存音频直链，刷新后仍保留", "success");
    });

    root.querySelector("#clearLink").addEventListener("click", function () {
      setLink(set, "");
      delete linkFailed[set.id];
      stopAll();
      CET.app.rerender();
      UI().toast("已移除音频直链", "warn");
    });

    /* 本地音频导入：存 IndexedDB，刷新可恢复 */
    var fileInput = root.querySelector("#audioFile");
    root.querySelector("#importAudio").addEventListener("click", function () { fileInput.click(); });
    fileInput.addEventListener("change", function () {
      var file = fileInput.files && fileInput.files[0];
      if (!file) return;
      var max = (CET.audioStore && CET.audioStore.MAX_BYTES) || 30 * 1024 * 1024;
      if (file.size > max) {
        UI().toast("文件过大（" + fmtSize(file.size) + "），请选择 30 MB 以内的音频", "error");
        fileInput.value = "";
        return;
      }
      var objUrl = URL.createObjectURL(file);

      function useIt() {
        if (audioURLs[set.id]) {
          try { URL.revokeObjectURL(audioURLs[set.id]); } catch (e) { /* 忽略 */ }
        }
        audioURLs[set.id] = objUrl;
        audioMeta[set.id] = { name: file.name, size: file.size, duration: 0 };
        delete blobFailed[set.id];
        stopAll();
        CET.app.rerender();
        UI().toast("已导入本地音频并保存在本机，刷新后自动恢复", "success");
      }

      if (!CET.audioStore) {
        useIt();
        UI().toast("此环境不支持本地数据库，音频只在本次会话有效", "warn");
        return;
      }
      CET.audioStore.put({
        id: set.id, name: file.name, size: file.size, duration: 0, blob: file, at: Date.now()
      }).then(useIt).catch(function () {
        useIt();
        UI().toast("音频已导入，但写入本地数据库失败：仅本次会话有效", "warn");
      });
    });

    root.querySelector("#clearAudio").addEventListener("click", function () {
      var old = audioURLs[set.id];
      delete audioURLs[set.id];
      delete audioMeta[set.id];
      delete blobFailed[set.id];
      if (old) { try { URL.revokeObjectURL(old); } catch (e) { /* 忽略 */ } }
      if (CET.audioStore) CET.audioStore.remove(set.id).catch(function () { /* 忽略 */ });
      stopAll();
      CET.app.rerender();
      UI().toast("已移除本地导入的音频", "warn");
    });

    if (!isOrig && player.idx >= 0) highlight(player.idx);
  }

  /* ---------------- 完整版 / 精听版 ---------------- */

  // 统一解析当前套次的可用音源（优先级：直链 > 在线原音 > 本地导入 > 内置 > 语音合成）
  function resolveSources(entry) {
    var set = entry.set;
    var key = entry.key;
    var link = getLinkByKey(key);
    var blobUrl = audioURLs[key] || "";
    var meta = audioMeta[key] || null;
    var online = set ? onlineFor(set) : entry.item;
    var builtin = set ? builtinFor(set) : (entry.item && entry.item.local ? entry.item.local : "");
    var linkBlocked = !!linkFailed[key];
    var blobBlocked = !!blobFailed[key];
    var onlineBlocked = !!linkFailed["online:" + key];
    var builtinBlocked = !!linkFailed["builtin:" + key];
    var mode = "none", audioSrc = "", srcLabel = "暂无音频";
    if (link && !linkBlocked) { mode = "link"; srcLabel = "原音直链"; audioSrc = link; }
    // 本地真题原音优先于在线引用：按年份存放在 assets/audio/<年份>/，可离线播放
    else if (builtin && !builtinBlocked) {
      mode = "builtin";
      srcLabel = isLocalAudio(builtin) ? "真题原音（本地）" : "内置原音";
      audioSrc = builtin;
    }
    else if (online && !onlineBlocked) { mode = "online"; srcLabel = "在线真题原音"; audioSrc = online.url; }
    else if (blobUrl && !blobBlocked) { mode = "blob"; srcLabel = "本地导入"; audioSrc = blobUrl; }
    else if (set && set.lines && set.lines.length) { mode = "tts"; srcLabel = "语音合成"; }
    return {
      key: key, set: set, item: entry.item, link: link, blobUrl: blobUrl, meta: meta,
      online: online, builtin: builtin, linkBlocked: linkBlocked, blobBlocked: blobBlocked,
      onlineBlocked: onlineBlocked, builtinBlocked: builtinBlocked,
      mode: mode, audioSrc: audioSrc, srcLabel: srcLabel,
      isOrig: mode === "link" || mode === "online" || mode === "blob" || mode === "builtin"
    };
  }

  function srcDetailText(res) {
    if (res.mode === "link") return "站外直链：" + res.link;
    if (res.mode === "online") return "在线原音：" + res.online.url + "（需联网，来自 Couldyyy9/cet-website）";
    if (res.mode === "blob") {
      return "本地文件：" + (res.meta && res.meta.name ? res.meta.name : "已导入") +
        (res.meta && res.meta.size ? " · " + fmtSize(res.meta.size) : "");
    }
    if (res.mode === "builtin") return (isLocalAudio(res.builtin) ? "本地真题原音：" : "内置原音：") + res.builtin;
    if (res.mode === "tts") return "浏览器语音合成（英音 en-GB 优先，非官方原音）";
    return "当前没有可用音频";
  }

  function audioBadgeHtml(res) {
    return '<span class="src-badge ' + res.mode + '" id="srcBadge">当前来源：' + res.srcLabel + "</span>";
  }

  function backToGrid() {
    stopAll();
    ui.setId = null;
    ui.exam = null;
    ui.mode = null;
    draft = {};
    revealed = false;
    CET.app.rerender();
  }

  // 可选音频工具：直链 / 本地导入 / 在线地址（三处页面共用）
  function audioToolsHtml(res) {
    return '<details class="fold" id="audioTools">' +
      "<summary>音频来源：直链 / 本地导入（可选）</summary>" +
      '<div class="fold-body">' +
        '<div class="audio-note"><span>i</span><div>' +
          "外部直链优先于在线原音；本地导入保存在本机 IndexedDB，刷新自动恢复。在线原音为整卷一段，需联网。" +
        "</div></div>" +
        (res.online
          ? '<div class="audio-block"><div class="audio-block-head"><b>在线真题原音</b><span class="tiny dim">整卷一段</span></div>' +
            '<div class="res-foot"><span class="res-url">' + UI().esc(res.online.url) + "</span>" +
            '<button class="res-copy" type="button" data-copy="' + UI().esc(res.online.url) + '">复制地址</button></div></div>'
          : "") +
        '<div class="audio-block">' +
          '<div class="audio-block-head"><b>音频直链</b><span class="tiny dim">优先级最高</span></div>' +
          '<div class="link-form">' +
            '<input type="url" id="linkInput" placeholder="https://example.com/lesson.mp3" value="' +
              UI().esc(res.link) + '" aria-label="音频直链" />' +
            '<button class="btn sm primary" id="saveLink" type="button">保存直链</button>' +
            '<button class="btn sm ghost" id="clearLink" type="button"' + (res.link ? "" : " disabled") + ">移除直链</button>" +
          "</div>" +
          (res.link
            ? '<div class="res-foot"><span class="res-url">' + UI().esc(res.link) + "</span>" +
              '<button class="res-copy" type="button" data-copy="' + UI().esc(res.link) + '">复制链接</button></div>'
            : '<p class="tiny dim" style="margin:6px 0 0">只支持 http(s) 的音频文件地址（mp3 / m4a / wav 等）。</p>') +
        "</div>" +
        '<div class="audio-block">' +
          '<div class="audio-block-head"><b>本地导入</b><span class="tiny dim">' +
            (res.meta && res.blobUrl
              ? "已导入：" + UI().esc(res.meta.name || "本地音频") +
                (res.meta.size ? " · " + fmtSize(res.meta.size) : "")
              : "尚未导入本地音频") +
          "</span></div>" +
          '<div class="import-row">' +
            '<button class="btn sm" id="importAudio" type="button">导入本地音频</button>' +
            '<button class="btn sm ghost" id="clearAudio" type="button"' + (res.blobUrl ? "" : " disabled") + ">移除导入</button>" +
            '<span class="tiny dim">支持 mp3 / m4a / wav，单个不超过 30 MB</span>' +
            '<input type="file" id="audioFile" accept="audio/*,.mp3,.m4a,.wav,.ogg" hidden />' +
          "</div>" +
        "</div>" +
      "</div></details>";
  }

  function bindAudioTools(root, res) {
    var key = res.key;
    var linkInput = root.querySelector("#linkInput");
    root.querySelector("#saveLink").addEventListener("click", function () {
      var raw = (linkInput && linkInput.value ? linkInput.value : "").trim();
      if (!raw) { UI().toast("请先粘贴音频 http(s) 直链", "warn"); return; }
      if (!/^https?:\/\//i.test(raw)) { UI().toast("只支持 http(s) 开头、指向音频文件的直链", "warn"); return; }
      setLinkByKey(key, raw);
      delete linkFailed[key];
      stopAll();
      CET.app.rerender();
      UI().toast("已保存音频直链，刷新后仍保留", "success");
    });
    root.querySelector("#clearLink").addEventListener("click", function () {
      setLinkByKey(key, "");
      delete linkFailed[key];
      stopAll();
      CET.app.rerender();
      UI().toast("已移除音频直链", "warn");
    });

    var fileInput = root.querySelector("#audioFile");
    root.querySelector("#importAudio").addEventListener("click", function () { fileInput.click(); });
    fileInput.addEventListener("change", function () {
      var file = fileInput.files && fileInput.files[0];
      if (!file) return;
      var max = (CET.audioStore && CET.audioStore.MAX_BYTES) || 30 * 1024 * 1024;
      if (file.size > max) {
        UI().toast("文件过大（" + fmtSize(file.size) + "），请选择 30 MB 以内的音频", "error");
        fileInput.value = "";
        return;
      }
      var objUrl = URL.createObjectURL(file);
      function useIt() {
        if (audioURLs[key]) {
          try { URL.revokeObjectURL(audioURLs[key]); } catch (e) { /* 忽略 */ }
        }
        audioURLs[key] = objUrl;
        audioMeta[key] = { name: file.name, size: file.size, duration: 0 };
        delete blobFailed[key];
        stopAll();
        CET.app.rerender();
        UI().toast("已导入本地音频并保存在本机，刷新后自动恢复", "success");
      }
      if (!CET.audioStore) {
        useIt();
        UI().toast("此环境不支持本地数据库，音频只在本次会话有效", "warn");
        return;
      }
      CET.audioStore.put({
        id: key, name: file.name, size: file.size, duration: 0, blob: file, at: Date.now()
      }).then(useIt).catch(function () {
        useIt();
        UI().toast("音频已导入，但写入本地数据库失败：仅本次会话有效", "warn");
      });
    });

    root.querySelector("#clearAudio").addEventListener("click", function () {
      var old = audioURLs[key];
      delete audioURLs[key];
      delete audioMeta[key];
      delete blobFailed[key];
      if (old) { try { URL.revokeObjectURL(old); } catch (e) { /* 忽略 */ } }
      if (CET.audioStore) CET.audioStore.remove(key).catch(function () { /* 忽略 */ });
      stopAll();
      CET.app.rerender();
      UI().toast("已移除本地导入的音频", "warn");
    });
  }

  function bindOrigAudio(root, res) {
    var el = root.querySelector("#origAudio");
    if (!el) return;
    el.addEventListener("play", function () {
      player.playing = true;
      updatePlayBtn();
    });
    el.addEventListener("pause", function () {
      if (el.ended) return;
      player.playing = false;
      updatePlayBtn();
    });
    el.addEventListener("ended", function () {
      player.playing = false;
      updatePlayBtn();
    });
    el.addEventListener("error", function () {
      if (res.mode === "link") {
        linkFailed[res.key] = true;
        UI().toast("该地址不允许站外播放（跨域或 403），请下载音频后点「导入本地音频」", "error");
      } else {
        if (res.mode === "online") linkFailed["online:" + res.key] = true;
        else if (res.mode === "blob") blobFailed[res.key] = true;
        else if (res.mode === "builtin") linkFailed["builtin:" + res.key] = true;
        UI().toast("音频加载失败，已尝试切换其他来源", "error");
      }
      stopAll();
      CET.app.rerender();
    });
  }

  // 完整版（无原文套题）：只有整卷原音，不编造题目
  function renderOnlineFull(root, entry) {
    var res = resolveSources(entry);
    var audioEl = res.audioSrc
      ? '<audio id="origAudio" controls preload="metadata" playsinline src="' + UI().esc(res.audioSrc) +
        '" style="width:100%;margin-top:10px"></audio>'
      : "";
    var hint = res.audioSrc
      ? "整卷原音为一段录音，从开头播放；本套暂无题目文本，不能作答判分。"
      : "当前没有可用音频：请粘贴直链或导入本地音频。";

    root.innerHTML = '<div class="view-enter">' +
      '<div class="row" style="margin-bottom:12px;gap:10px;flex-wrap:wrap">' +
        '<button class="btn sm ghost" id="backSets" type="button">← 返回年份列表</button>' +
        '<div class="spacer"></div>' + levelTag(entry.item.level) +
        '<span class="tag">' + UI().esc(examLabel(entry.item)) + "</span>" +
        '<span class="tag accent">完整版</span>' +
        '<span class="tag">暂无原文</span>' +
      "</div>" +
      '<div class="card">' +
        '<div class="row between wrap" style="gap:10px;margin-bottom:6px">' +
          '<h2 class="listen-title">' + UI().esc(examLabel(entry.item)) + " · 完整版</h2>" +
          '<button class="btn sm" id="toIntensive" type="button">精听版 →</button>' +
        "</div>" +
        '<p class="set-source">该套暂无题目与原文整理，仅提供整卷真题原音（1 段）。</p>' +
        '<div class="player">' +
          '<div class="row between wrap" style="gap:8px;margin-bottom:10px">' + audioBadgeHtml(res) +
            '<span class="tiny dim listen-src-detail">' + UI().esc(srcDetailText(res)) + "</span></div>" +
          audioEl +
          '<p class="play-hint" id="playHint">' + UI().esc(hint) + "</p>" +
          '<div class="audio-note" style="margin-top:10px"><span>i</span><div>' +
            "本套<b>没有整理题目与逐字稿</b>，因此不能作答判分；本站不会为没有文本的套题生成题目或原文。" +
          "</div></div>" +
        "</div>" +
      "</div>" +
      audioToolsHtml(res) +
    "</div>";

    // 首播提速：滚到哪一篇就提前拉哪一篇的音频（只预载可见篇，避免一次下 8 个文件）
    (function warmClips() {
      var list = root.querySelectorAll(".tp-audio");
      if (!list.length) { return; }
      var warm = function (a) {
        if (!a || a.getAttribute("data-warm") === "1") { return; }
        a.setAttribute("data-warm", "1");
        try { a.setAttribute("preload", "auto"); } catch (e) { /* 忽略 */ }
        if (a.paused && a.readyState === 0) { try { a.load(); } catch (e) { /* 忽略 */ } }
      };
      warm(list[0]);
      if (!window.IntersectionObserver) { return; }
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (!en.isIntersecting) { return; }
          warm(en.target);
          io.unobserve(en.target);
        });
      }, { rootMargin: "400px 0px" });
      Array.prototype.forEach.call(list, function (a) { io.observe(a); });
    })();

    bindCopyButtons(root);
    root.querySelector("#backSets").addEventListener("click", backToGrid);
    root.querySelector("#toIntensive").addEventListener("click", function () {
      stopAll();
      ui.mode = "intensive";
      player.idx = -1;
      player.playing = false;
      player.auto = true;
      player.loop = true;
      CET.app.rerender();
    });
    bindOrigAudio(root, res);
    bindAudioTools(root, res);
  }

  // 精听版（无原文）：整卷原音跟听
  function renderIntensiveNoText(root, entry) {
    var res = resolveSources(entry);
    var audioEl = res.audioSrc
      ? '<audio id="origAudio" controls preload="metadata" playsinline src="' + UI().esc(res.audioSrc) +
        '" style="width:100%;margin-top:10px"></audio>'
      : "";
    var hint = res.audioSrc
      ? "整卷原音是一段录音，无法逐句切分；请从头到尾跟听。"
      : "当前没有可用音频：可在下方粘贴直链或导入本地音频后再跟听。";

    var title = entry.set ? entry.set.title : examLabel(entry.item);
    var sourceLine = entry.set
      ? entry.set.source
      : "该套暂无题目与原文整理，只有整卷原音。";
    root.innerHTML = '<div class="view-enter">' +
      '<div class="row" style="margin-bottom:12px;gap:10px;flex-wrap:wrap">' +
        '<button class="btn sm ghost" id="backSets" type="button">← 返回年份列表</button>' +
        '<div class="spacer"></div>' + levelTag(entry.item.level) +
        '<span class="tag">' + UI().esc(examLabel(entry.item)) + "</span>" +
        '<span class="tag accent">精听版</span>' +
        '<span class="tag">暂无原文</span>' +
      "</div>" +
      '<div class="card">' +
        '<div class="row between wrap" style="gap:10px;margin-bottom:6px">' +
          '<h2 class="listen-title">' + UI().esc(title) + " · 精听版</h2>" +
          '<button class="btn sm" id="toFull" type="button">完整版 →</button>' +
        "</div>" +
        '<p class="set-source">' + UI().esc(sourceLine) + "</p>" +
        '<div class="audio-note"><span>i</span><div>' +
          "<b>题库未提供听力原文/译文</b>。本页只提供整卷原音跟听；题目作答请回完整版。" +
        "</div></div>" +
        '<div class="player" style="margin-top:12px">' +
          '<div class="row between wrap" style="gap:8px;margin-bottom:10px">' + audioBadgeHtml(res) +
            '<span class="tiny dim listen-src-detail">' + UI().esc(srcDetailText(res)) + "</span></div>" +
          audioEl +
          '<p class="play-hint" id="playHint">' + UI().esc(hint) + "</p>" +
        "</div>" +
      "</div>" +
      audioToolsHtml(res) +
    "</div>";

    bindCopyButtons(root);
    root.querySelector("#backSets").addEventListener("click", backToGrid);
    root.querySelector("#toFull").addEventListener("click", function () {
      stopAll();
      ui.mode = "full";
      player.idx = -1;
      player.playing = false;
      CET.app.rerender();
    });
    bindOrigAudio(root, res);
    bindAudioTools(root, res);
  }

  // 精听版（有原文）：逐句 + 循环 / 上一句下一句 / 语速 / 原文开关
  function renderIntensive(root, entry) {
    var set = entry.set;
    var res = resolveSources(entry);
    sourceMode = res.isOrig ? res.mode : "tts";
    var useOrigAudio = !!res.isOrig;
    var audioEl = res.isOrig
      ? '<audio id="origAudio" controls preload="metadata" playsinline src="' + UI().esc(res.audioSrc) +
        '" style="width:100%;margin-top:10px"></audio>'
      : "";
    var origBlock = res.isOrig
      ? '<div class="orig-block">' +
          '<div class="row between wrap" style="gap:8px;margin-bottom:6px">' + audioBadgeHtml(res) +
            '<span class="tiny dim listen-src-detail">' + UI().esc(srcDetailText(res)) + "</span></div>" +
          audioEl +
          '<p class="tiny dim" style="margin-top:6px">整卷原音从开头播放，无法定位到第 N 句；逐句请用下方播放器。</p>' +
        "</div>"
      : '<p class="tiny dim">当前没有可用的整卷原音；逐句精听仍可用浏览器语音合成继续。</p>';

    var passages = (set.passages && set.passages.length)
      ? set.passages
      : [{ label: "全文", kind: "听力", from: 0, to: (set.lines || []).length - 1, qs: [] }];
    function fmtDur(sec) {
      var m = Math.floor(sec / 60);
      var s = Math.round(sec % 60);
      return m + ":" + (s < 10 ? "0" : "") + s;
    }
    // 每句独立控件：偏好按套 + 句 id 存 localStorage，刷新/切篇后保留
    function loadLineCtl() {
      var raw = null;
      try { raw = localStorage.getItem(LINE_CTL_KEY); } catch (e) { raw = null; }
      if (!raw) { return; }
      try {
        var o = JSON.parse(raw) || {};
        var sc = o[set.id] || {};
        lineRates = sc.rates || {};
        lineLoops = sc.loops || {};
        lineReps = sc.reps || {};
      } catch (e) { /* 数据损坏时忽略，用默认值 */ }
    }
    function saveLineCtl() {
      try {
        var raw = localStorage.getItem(LINE_CTL_KEY);
        var o = raw ? (JSON.parse(raw) || {}) : {};
        o[set.id] = { rates: lineRates, loops: lineLoops, reps: lineReps };
        localStorage.setItem(LINE_CTL_KEY, JSON.stringify(o));
      } catch (e) { /* 无痕模式等情况下静默 */ }
    }
    function lineRate(i) {
      var v = parseFloat(lineRates[i]);
      if (!isFinite(v) || v < 0.5 || v > 2) { v = player.rate; }
      return Math.round(v * 20) / 20; // 对齐 0.05 步进
    }
    function lineRepsOf(i) {
      var v = parseInt(lineReps[i], 10);
      // 预设 1/3/5/10，另外允许 1-99 的自定义遍数
      if (isFinite(v) && v >= 1 && v <= 99) { return v; }
      return 1;
    }
    // 逐句小段音频：按词级句界从真题原音切出的独立 mp3，原生控件可自由拖动
    function lineClipOf(i) {
      var map = (CET.data && CET.data.lineClips && CET.data.lineClips[set.id]) || null;
      return (map && (map[String(i)] || map[i])) || "";
    }
    // 对话按说话人整轮切分：返回该轮首句的整轮音频信息。
    // 同一人连续说的多句只挂一个播放器（男/女各一整段），不再逐句切碎。
    function turnOf(i) {
      var d = CET.data || {};
      var tc = d.turnClips && d.turnClips[set.id];
      if (!tc) return null;
      var t = tc[String(i)] || tc[i];
      return t || null;
    }
    // 该句是否落在某个整轮内部但不是首句（即被上一句的整轮播放器覆盖）
    function speakersInTurn(i) {
      var d = CET.data || {};
      var tc = d.turnClips && d.turnClips[set.id];
      if (!tc) return false;
      for (var k in tc) {
        var t = tc[k];
        if (t && i > +k && i <= t.end) return true;
      }
      return false;
    }
    function isDialogue(p) { return /对话/.test(p.label || ""); }
    // 句界：优先用 ffmpeg 停顿检测写进数据的 set.lineBounds（相对本篇 clip）；
    // 没有实测数据的套题才退回按句长估算。
    function clipTiming(p, i) {
      var cb = getBound(set.id, i);
      if (cb) return { start: cb.s, end: cb.e, custom: true };
      var lb = set.lineBounds && set.lineBounds[i];
      if (lb && isFinite(lb[0]) && isFinite(lb[1]) && lb[1] > lb[0]) {
        return { start: lb[0], end: lb[1] };
      }
      var lines = set.lines || [];
      var total = 0, before = 0, cur = 0;
      for (var k = p.from; k <= p.to; k++) {
        var len = Math.max(1, ((lines[k] && lines[k].en) || "").length);
        if (k < i) before += len;
        if (k === i) cur = len;
        total += len;
      }
      var d = p.dur || 0;
      return { start: total ? (before / total) * d : 0, end: total ? ((before + cur) / total) * d : 0 };
    }
    function clipAudio(pi) { return root.querySelector('[data-tp-audio="' + pi + '"]'); }
    function pauseClips() {
      root.querySelectorAll(".tp-audio").forEach(function (a) { a.pause(); });
    }
    function rateLabel(v) {
      return (Math.round(v * 100) / 100).toFixed(2) + "×";
    }
    loadLineCtl();
    var hasAudio = !!res.isOrig || passages.some(function (p) { return !!p.clip; });
    var ctlHtml = hasAudio
      ? '<div class="int-bulk" id="intCtl"><span class="tiny dim">全部设为</span>' +
        '<input type="range" id="bulkRate" min="0.5" max="2" step="0.05" value="1" aria-label="批量倍速 0.5 到 2 倍" />' +
        '<b class="rate-now" id="bulkRateVal">' + rateLabel(1) + "</b>" +
        '<button class="chip" id="bulkApply" type="button">应用到全部</button>' +
        '<button class="chip" id="bulkQuick06" type="button">全部 0.6×</button>' +
        '<button class="chip" id="bulkQuick08" type="button">全部 0.8×</button>' +
        '<button class="chip" id="bulkQuick1" type="button">全部 1×</button>' +
        '<span class="tiny dim int-note">批量只改当前值，之后各句的单独调整会各自保留</span></div>'
      : "";
    var tpHtml = passages.map(function (p, pi) {
      var seg = (set.lines || []).slice(p.from, p.to + 1).map(function (line, k) {
        var i = p.from + k;
        var rt = lineRate(i);
        var onLoop = !!lineLoops[i];
        var reps = lineRepsOf(i);
        var isPreset = (reps === 1 || reps === 3 || reps === 5 || reps === 10);
        var repOpts = [1, 3, 5, 10].map(function (n) {
          return '<option value="' + n + '"' + (isPreset && n === reps ? " selected" : "") + ">" + n + " 遍</option>";
        }).join("") + '<option value="custom"' + (isPreset ? "" : " selected") + ">自定义…</option>";
        var customInput = '<input type="number" class="line-reps-custom" data-line-reps-custom="' + i + '" ' +
          'min="1" max="99" step="1" value="' + (isPreset ? reps : reps) + '" ' +
          'aria-label="第 ' + (i + 1) + ' 句自定义循环遍数"' + (isPreset ? " hidden" : "") + " />";
        var clipUrl = lineClipOf(i);
        var lineAudio = "";
        var lineExtra = "";
        // 是否处于对话整轮数据中（不依赖 passages 是否有对话标签：
        // 2025 多套没有 passages 数组，前端会退化成"全文"段落，
        // 因此直接用 turnClips 判断，确保所有 25-26 对话都按说话人整轮显示）
        var hasTurnData = !!(CET.data && CET.data.turnClips && CET.data.turnClips[set.id]);
        var turn = hasTurnData ? turnOf(i) : null;
        if (turn) {
          // 说话人整轮：一个播放器覆盖这一人连续说的全部句子
          var spName = turn.sp === "M" ? "男声" : (turn.sp === "W" ? "女声" : "说话人");
          lineAudio = '<div class="line-audio-row turn-audio-row">' +
              '<span class="turn-badge ' + (turn.sp === "W" ? "w" : "m") + '">' + spName + " · 整轮 " + turn.n + " 句</span>" +
              '<audio class="line-audio turn-audio" controls preload="none" playsinline ' +
                'aria-label="' + spName + '整轮音频（第 ' + (i + 1) + ' 至 ' + (turn.end + 1) + ' 句）" src="' + UI().esc(turn.url) + '"></audio>' +
            "</div>";
        } else if (clipUrl && !(hasTurnData && speakersInTurn(i))) {
          lineAudio = '<div class="line-audio-row">' +
              '<audio class="line-audio" controls preload="none" playsinline ' +
                'aria-label="第 ' + (i + 1) + ' 句逐句音频" src="' + UI().esc(clipUrl) + '"></audio>' +
            "</div>";
        }
        return '<div class="line' + (clipUrl || turn ? " has-clip" : "") + '" data-line="' + i + '" tabindex="0">' +
          '<div class="line-main">' +
            '<span class="sp">' + UI().esc(line.sp) + "</span>" +
            '<span class="line-no">第 ' + (i + 1) + " 句</span>" +
            '<span class="txt">' + UI().esc(line.en) +
              '<span class="cn">' + UI().esc(line.cn) + "</span></span>" +
          "</div>" +
          lineAudio +
          '<div class="line-ctl" data-ctl="' + i + '">' +
            '<button class="play-mini" data-line-play="' + i + '" type="button" title="播放这句">' +
              SPEAK_SM + "<span>播放这句</span></button>" +
            '<input type="range" class="line-slider" data-line-slider="' + i + '" min="0.5" max="2" step="0.05" value="' +
              rt.toFixed(2) + '" aria-label="第 ' + (i + 1) + ' 句倍速" />' +
            '<b class="line-rate-val" data-line-val="' + i + '">' + rateLabel(rt) + "</b>" +
            '<button class="line-loop' + (onLoop ? " on" : "") + '" data-line-loop="' + i + '" type="button" ' +
              'aria-label="第 ' + (i + 1) + ' 句循环" aria-pressed="' + (onLoop ? "true" : "false") + '">循环</button>' +
            '<label class="line-reps">遍数<select data-line-reps="' + i + '" aria-label="第 ' + (i + 1) + ' 句循环遍数">' +
              repOpts + "</select>" + customInput + "</label>" +
            '<button class="line-calib' + (getBound(set.id, i) ? " on" : "") + '" data-line-calib="' + i + '" type="button" ' +
              'aria-label="校准第 ' + (i + 1) + ' 句句界" title="校准音频与这句话的对应时间">' +
              (getBound(set.id, i) ? "已校准" : "校准") + "</button>" +
          "</div>" +
          '<div class="calib-panel" data-calib-panel="' + i + '" hidden>' +
            '<div class="calib-row">' +
              '<span class="calib-title">句界校准 · 第 ' + (i + 1) + ' 句</span>' +
              '<span class="calib-src" data-calib-src="' + i + '"></span>' +
            "</div>" +
            '<div class="calib-row">' +
              '<label>起点 <input type="number" step="0.01" min="0" data-calib-s="' + i + '" aria-label="起点秒数" /></label>' +
              '<button class="chip xs" type="button" data-calib-mark="' + i + '" data-field="s">取当前</button>' +
            "</div>" +
            '<div class="calib-row">' +
              '<label>终点 <input type="number" step="0.01" min="0" data-calib-e="' + i + '" aria-label="终点秒数" /></label>' +
              '<button class="chip xs" type="button" data-calib-mark="' + i + '" data-field="e">取当前</button>' +
            "</div>" +
            '<div class="calib-row calib-actions">' +
              '<button class="chip sm primary" type="button" data-calib-save="' + i + '">保存校准</button>' +
              '<button class="chip sm" type="button" data-calib-clear="' + i + '">清除</button>' +
            "</div>" +
            '<p class="calib-tip">播放音频，把进度拖到这句话开始处点起点「取当前」，结束处点终点「取当前」，再保存；也可直接输入秒数。</p>' +
          "</div>" +
        "</div>";
      }).join("");
      var qs = p.qs || [];
      var qChips = qs.length
        ? '<span class="tiny dim">题目：</span>' + qs.map(function (n) {
            var q = (set.questions || []).filter(function (x) { return x.no === n; })[0];
            var ans = q && typeof q.answer === "number" ? "ABCD"[q.answer] : "?";
            return '<span class="q-chip" title="正确答案 ' + ans + '">Q' + n + "</span>";
          }).join("")
        : '<span class="tiny dim">本套题库未给出该篇对应题号</span>';
      var playerRow = p.clip
        ? '<div class="tp-player">' +
            '<button class="btn sm" type="button" data-tp-play="' + pi + '">播放本篇</button>' +
            '<audio class="tp-audio" data-tp-audio="' + pi + '" controls preload="metadata" playsinline type="audio/mpeg" src="' + UI().esc(p.clip) + '"></audio>' +
            '<span class="tiny dim tp-dur">本篇 ' + fmtDur(p.dur || 0) + "</span>" +
            '<button class="chip' + (passLoop === pi ? " active" : "") + '" type="button" data-tp-loop="' + pi + '">本篇循环</button>' +
          "</div>"
        : "";
      return '<section class="tp" data-tp="' + pi + '" data-tp-label="' + UI().esc(p.label) + '">' +
        '<div class="tp-head">' +
          '<span class="tag">' + UI().esc(p.kind) + "</span>" +
          "<b>" + UI().esc(p.label) + "</b>" +
          '<span class="tiny dim">' + (p.to - p.from + 1) + " 句</span>" +
          '<span class="spacer"></span>' +
          '<button class="chip" type="button" data-tp-text="' + pi + '">显示原文</button>' +
          '<button class="chip active" type="button" data-tp-cn="' + pi + '">隐藏译文</button>' +
          '<button class="chip primary" type="button" data-tp-full="' + pi + '">整页展开</button>' +
          '<button class="chip" type="button" data-tp-fold="' + pi + '">收起</button>' +
        "</div>" +
        '<div class="tp-body" data-tp-body="' + pi + '">' +
          '<div class="tp-q">' + qChips +
            '<span class="spacer"></span>' +
            '<button class="btn sm ghost" type="button" data-tp-go="1">去完整版作答 →</button></div>' +
          playerRow +
          '<div class="transcript' + (player.hideText ? " text-off" : "") + '" data-tp-box="' + pi + '">' + seg + "</div>" +
        "</div>" +
      "</section>";
    }).join("");

    root.innerHTML = '<div class="view-enter">' +
      '<div class="row" style="margin-bottom:12px;gap:10px;flex-wrap:wrap">' +
        '<button class="btn sm ghost" id="backSets" type="button">← 返回年份列表</button>' +
        '<div class="spacer"></div>' + levelTag(set.level) +
        '<span class="tag accent">精听版</span>' +
        '<span class="tag">' + UI().esc(set.type) + "</span>" +
        '<button class="btn sm" id="toFull" type="button">完整版 →</button>' +
      "</div>" +
      '<div class="card">' +
        '<h2 class="listen-title">' + UI().esc(examLabel(entry.item)) + " · 精听版</h2>" +
        '<p class="set-source">' + UI().esc(set.title) + " · " + UI().esc(set.source || "") + "</p>" +
        '<div class="audio-note"><span>i</span><div>' +
          (useOrigAudio
            ? "本套使用<b>整卷真题原音</b>与<b>每篇独立切片</b>（本地 mp3）。圆形按钮播放/暂停整卷原音；" +
              "下方每篇有独立播放器，<b>句界按音频停顿检测</b>，点「播放这句」按实测起止播放。"
            : "真题原音是<b>整卷一段</b>，没有逐题时间戳。逐句朗读使用浏览器语音合成（非官方原音）。") +
        "</div></div>" +
        origBlock +
        '<div class="player" style="margin-top:12px">' +
          '<div class="player-top">' +
            '<button class="player-big" id="playBig" type="button" aria-label="播放">' + PLAY_ICO + "</button>" +
            '<div class="player-info"><strong id="playerState">' + (useOrigAudio ? "播放原音" : "播放全文") + '</strong><span id="playerStatus">未开始</span></div>' +
            '<div class="spacer"></div>' +
            '<div class="rate-slider"><span>语速 <b id="rateVal">' + player.rate.toFixed(2) + "x</b></span>" +
              '<input type="range" id="rateRange" min="50" max="130" step="5" value="' +
                Math.round(player.rate * 100) + '" aria-label="全局语速" /></div>' +
            '<button class="chip" id="originalChip" type="button" title="全部句子恢复真题原版语速">原版 1.00×</button>' +
            '<button class="chip" id="slowChip" type="button" title="全部句子切到 0.60x 精听速度">慢速 0.60×</button>' +
          "</div>" +
          '<div class="row wrap" style="gap:8px">' +
            '<button class="btn sm ghost" id="prevLine" type="button">上一句</button>' +
            '<button class="btn sm ghost" id="nextLine" type="button">下一句</button>' +
            (useOrigAudio
              ? ""
              : '<button class="chip' + (player.auto ? " active" : "") + '" id="autoBtn" type="button">连续播放</button>' +
                '<button class="chip' + (player.loop ? " active" : "") + '" id="loopBtn" type="button">循环</button>') +
          "</div>" +
          '<div class="bar thin" style="margin-top:12px"><i id="lineBar" style="width:0%"></i></div>' +
          '<p class="play-hint" id="playHint">' + (useOrigAudio
            ? "点圆形按钮播放/暂停整卷原音；逐句精听请点下方每篇的「播放这句」（句界按音频停顿检测）。"
            : "点圆形按钮从第 1 句开始逐句朗读；也可以直接点下方任意一句。") + "</p>" +
        "</div>" +
      "</div>" +
      '<div class="card" style="margin-top:16px">' +
        '<div class="row between wrap" style="gap:8px;margin-bottom:4px">' +
          '<h3 style="font-size:15px">逐句原文（按题型分篇）</h3>' +
          '<span class="tiny dim">' + passages.length + " 篇 · " + (set.lines || []).length + " 句" +
            (set.translationNote ? " · " + UI().esc(set.translationNote) : "") + "</span></div>" +
        '<div class="tp-list" id="tpList">' + ctlHtml + tpHtml + "</div>" +
        (set.clipNote
          ? '<p class="tiny dim clip-note" style="margin-top:8px">' + UI().esc(set.clipNote) + "</p>"
          : "") +
        '<p class="tiny dim play-ver" style="margin-top:4px">播放器 1129a（若点播放提示失败，请把版本号和提示原文发给我）</p>' +
        (set.transcriptNote
          ? '<p class="tiny dim" style="margin-top:8px">' + UI().esc(set.transcriptNote) + "</p>"
          : "") +
      "</div>" +
      audioToolsHtml(res) +
    "</div>";

    bindCopyButtons(root);
    root.querySelector("#backSets").addEventListener("click", backToGrid);
    root.querySelector("#toFull").addEventListener("click", function () {
      stopAll();
      ui.mode = "full";
      player.loop = false;
      player.idx = -1;
      player.playing = false;
      player.auto = true;
      CET.app.rerender();
    });
    bindOrigAudio(root, res);
    bindAudioTools(root, res);

    // 句界：优先用 ASR 对齐得到的实测时间（set.lineBounds），没有才按句长估算
    function lineTiming(i) {
      var a = root.querySelector("#origAudio");
      var dur = a && isFinite(a.duration) && a.duration > 0 ? a.duration : 0;
      var cb = getBound(set.id, i);
      if (cb) return { start: cb.s, end: cb.e, exact: true, custom: true };
      var lb = set.lineBounds && set.lineBounds[i];
      if (lb && isFinite(lb[0]) && isFinite(lb[1]) && lb[1] > lb[0]) {
        return { start: lb[0], end: lb[1], exact: true };
      }
      var ws = [], total = 0;
      (set.lines || []).forEach(function (l) {
        var w = Math.max(1, String(l.en || "").length);
        ws.push(w);
        total += w;
      });
      var acc = 0;
      for (var k = 0; k < i; k++) { acc += ws[k]; }
      if (!dur || !total || !ws[i]) { return { start: NaN, end: NaN, exact: false }; }
      return { start: (acc / total) * dur, end: ((acc + ws[i]) / total) * dur, exact: false };
    }
  function seekHint(i, t) {
    if (t && t.custom) return "正在播放第 " + (i + 1) + " 句（已校准）";
    return t && t.exact
      ? "正在播放第 " + (i + 1) + " 句（实测句界）"
      : "正在播放第 " + (i + 1) + " 句附近（按句长估算，可能不准 · 可点「校准」修正）";
  }
    function activeClip() {
      var found = null;
      root.querySelectorAll(".tp-audio").forEach(function (a) {
        if (!found && !a.paused) { found = a; }
      });
      return found;
    }
    function highlightLine(i) {
      root.querySelectorAll(".line").forEach(function (el) {
        el.classList.toggle("on", parseInt(el.getAttribute("data-line"), 10) === i);
      });
      var bar = root.querySelector("#lineBar");
      var st = root.querySelector("#playerStatus");
      var a = activeClip() || root.querySelector("#origAudio");
      if (!a || !isFinite(a.duration) || a.duration <= 0) { return; }
      if (bar) { bar.style.width = ((a.currentTime / a.duration) * 100).toFixed(2) + "%"; }
      if (st) {
        var isClip = a.classList.contains("tp-audio");
        st.textContent = (i >= 0 ? "第 " + (i + 1) + " 句附近 · " : "") + (isClip ? "本篇 " : "") +
          fmtTime(a.currentTime) + " / " + fmtTime(a.duration);
      }
    }
    // 程序内定位的 seeking 事件是异步派发的：慢网络下可能晚于任何固定时间窗（曾用 500ms 判定，
    // 导致首播时被误判为用户拖动、单句循环被取消）。改为按次数消费，15s 过期兜底防泄漏。
    var internalSeeks = 0;
    var internalSeekMark = 0;
    function markInternalSeek() { internalSeeks += 1; internalSeekMark = Date.now(); }
    function isInternalSeek() {
      if (internalSeeks > 0 && Date.now() - internalSeekMark < 15000) {
        internalSeeks -= 1;
        return true;
      }
      return false;
    }
    function playOrigAt(i) {
      var a = root.querySelector("#origAudio");
      if (!a) { setHint("播放器还没准备好，请刷新页面后重试", "warn"); return; }
      UI().stopSpeak();
      pauseClips();
      var t = lineTiming(i);
      if (!isFinite(t.start)) {
        setHint("音频时长还没加载出来：先用上方音频条播放一下，再点句子定位", "warn");
        return;
      }
      markInternalSeek();
      try { a.currentTime = t.start; } catch (e) {
        setHint("定位失败：" + (e && e.message ? e.message : "未知原因"), "warn");
        return;
      }
      player.idx = i;
      highlightLine(i);
      stopAt = t.end;
      setHint(seekHint(i, t), "");
      var p = a.play();
      if (p && p.catch) {
        p.catch(function (err) {
          stopAt = null;
          var code = err && err.name ? err.name : "Error";
          var me = "";
          try { if (a.error) { me = " / 媒体错误码 " + a.error.code; } } catch (e2) { /* 忽略 */ }
          var tip = "播放失败：" + code +
            (code === "NotAllowedError" ? "（浏览器要求先点一下页面再播放）" : "：" + (err && err.message ? err.message : "未知原因")) +
            me + "（readyState " + a.readyState + "，networkState " + a.networkState + "）";
          try { console.error("[听力播放失败-整卷]", tip, a); } catch (e3) { /* 忽略 */ }
          setHint(tip, "warn");
          UI().toast("原音播放失败，可用上方音频条手动播放", "error");
        });
      } else {
        setHint(seekHint(i, t), "");
      }
    }

    root.querySelector("#playBig").addEventListener("click", function () {
      if (useOrigAudio) {
        var a = root.querySelector("#origAudio");
        if (!a) { setHint("播放器还没准备好，请刷新页面后重试", "warn"); return; }
        pauseClips();
        if (!a.paused) { a.pause(); setHint("已暂停", ""); return; }
        stopAt = null;
        setHint("正在播放整卷原音", "");
        UI().stopSpeak();
        try { a.playbackRate = player.rate; } catch (e4) { /* 忽略 */ }
        var p = a.play();
        if (p && p.catch) {
          p.catch(function (err) {
            var code = err && err.name ? err.name : "Error";
            var me = "";
            try { if (a.error) { me = " / 媒体错误码 " + a.error.code; } } catch (e2) { /* 忽略 */ }
            var tip = "播放失败：" + code + "：" + (err && err.message ? err.message : "未知原因") + me +
              "（readyState " + a.readyState + "，networkState " + a.networkState + "）";
            try { console.error("[听力播放失败-整卷]", tip, a); } catch (e3) { /* 忽略 */ }
            setHint(tip, "warn");
            UI().toast("原音播放失败，可用上方音频条手动播放", "error");
          });
        } else {
          setHint("正在播放整卷原音（" + (player.idx >= 0 ? "第 " + (player.idx + 1) + " 句附近" : "从当前位置") + "）", "");
        }
        return;
      }
      if (player.playing) pausePlay();
      else playLine(player.idx >= 0 ? player.idx : 0);
    });

    function playAtLine(i) {
      var hit = passageOf(i);
      if (hit && hit.p.clip) { playClipAt(hit.pi, i); return; }
      if (useOrigAudio) { playOrigAt(i); return; }
      playLine(i);
    }
    root.querySelector("#prevLine").addEventListener("click", function () {
      var i = player.idx <= 0 ? 0 : player.idx - 1;
      playAtLine(i);
    });

    root.querySelector("#nextLine").addEventListener("click", function () {
      var last = (set.lines || []).length - 1;
      var i = player.idx < 0 ? 0 : player.idx + 1;
      if (i > last) { i = last; }
      playAtLine(i);
    });

    if (useOrigAudio) {
      var au = root.querySelector("#origAudio");
      if (au) {
        au.addEventListener("timeupdate", function () {
          highlightLine(player.idx);
          if (loopLine >= 0) {
            var lt = lineTiming(loopLine);
            if (isFinite(lt.end) && lt.end > lt.start && au.currentTime >= lt.end) {
              markInternalSeek();
              try { au.currentTime = lt.start; } catch (e) { /* 忽略 */ }
              player.idx = loopLine;
              return;
            }
          }
          if (stopAt != null && au.currentTime >= stopAt) {
            stopAt = null;
            au.pause();
            var exactDone = !!(set.lineBounds && set.lineBounds.length);
            setHint(exactDone ? "本句播完，可点「下一句」继续" : "本句播完，可点「下一句」继续（按句长估算，可能不准）", "");
          }
        });
        au.addEventListener("play", function () {
          // 用原生音频条播放整卷时也按全局语速，避免「整卷是原速」的错觉
          try { au.playbackRate = player.rate; } catch (e4) { /* 忽略 */ }
          // 整卷原音的单句循环只在句界为「整卷绝对时间」时可靠；
          // 分篇 clip 套题的句界是 clip 相对时间（如 2025-12 第1套），在整卷上会跳错，因此取消
          var absBounds = !!(set.lineBounds && set.lineBounds.length) &&
            !(set.passages || []).some(function (p) { return !!p.clip; });
          if (loopLine >= 0 && (!absBounds || loopLine !== player.idx)) { loopLine = -1; syncLoopUi(); }
          if (passLoop >= 0) { passLoop = -1; syncLoopUi(); }
        });
        au.addEventListener("seeking", function () {
          if (isInternalSeek()) { return; }
          if (loopLine >= 0) { loopLine = -1; syncLoopUi(); }
          stopAt = null;
          player.idx = -1;
          highlightLine(-1);
        });
      }
    }

    var autoBtn = root.querySelector("#autoBtn");
    if (autoBtn) {
      autoBtn.addEventListener("click", function () {
        player.auto = !player.auto;
        autoBtn.classList.toggle("active", player.auto);
        setHint(player.auto ? "连续播放已开启" : "连续播放已关闭，只读当前句", "");
      });
    }

    var loopBtn = root.querySelector("#loopBtn");
    if (loopBtn) {
      loopBtn.addEventListener("click", function () {
        player.loop = !player.loop;
        loopBtn.classList.toggle("active", player.loop);
        setHint(player.loop ? "循环已开启：读到最后一句会回到第 1 句" : "循环已关闭", "");
      });
    }

    // 每篇独立的原文 / 译文开关与收起展开
    root.querySelectorAll("[data-tp-text]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var pi = btn.getAttribute("data-tp-text");
        var box = root.querySelector('[data-tp-box="' + pi + '"]');
        if (!box) return;
        var hidden = box.classList.contains("text-off");
        box.classList.toggle("text-off", !hidden);
        btn.textContent = hidden ? "隐藏原文" : "显示原文";
        btn.classList.toggle("active", hidden);
        setHint(hidden ? "本篇原文已显示" : "本篇原文已隐藏，先听再看", "");
      });
    });
    root.querySelectorAll("[data-tp-cn]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var pi = btn.getAttribute("data-tp-cn");
        var box = root.querySelector('[data-tp-box="' + pi + '"]');
        if (!box) return;
        var hidden = box.classList.contains("cn-off");
        box.classList.toggle("cn-off", !hidden);
        btn.textContent = hidden ? "隐藏译文" : "显示译文";
        btn.classList.toggle("active", hidden);
        setHint(hidden ? "本篇译文已显示" : "本篇译文已隐藏，先自己听再对照", "");
      });
    });
    root.querySelectorAll("[data-tp-fold]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var pi = btn.getAttribute("data-tp-fold");
        var sec = root.querySelector('[data-tp="' + pi + '"]');
        if (!sec) return;
        var folded = sec.classList.contains("folded");
        sec.classList.toggle("folded", !folded);
        btn.textContent = folded ? "收起" : "展开";
        btn.classList.toggle("active", !folded);
      });
    });
    root.querySelectorAll("[data-tp-full]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (fullView && fullView.btn === btn) { closeFullView(); return; }
        openFullView(parseInt(btn.getAttribute("data-tp-full"), 10), btn);
      });
    });
    root.querySelectorAll("[data-tp-go]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        stopAll();
        ui.mode = "full";
        player.loop = false;
        player.idx = -1;
        player.playing = false;
        CET.app.rerender();
      });
    });

    var rateRange = root.querySelector("#rateRange");
    if (rateRange) {
      rateRange.addEventListener("input", function (e) {
        player.rate = parseInt(e.target.value, 10) / 100;
        var val = root.querySelector("#rateVal");
        if (val) val.textContent = player.rate.toFixed(2) + "x";
        // 整卷原音 / 本篇 / 逐句正在播放的都立刻跟随，避免「整卷或本篇还是原速」的错觉
        var oa = root.querySelector("#origAudio");
        if (oa) { try { oa.playbackRate = player.rate; } catch (err) { /* 忽略 */ } }
        root.querySelectorAll(".tp-audio").forEach(function (a) {
          if (a.paused) return;
          // 正在单句循环时由该句自己的倍速接管，不覆盖
          if (loopLine >= 0 && player.idx === loopLine) return;
          try { a.playbackRate = player.rate; } catch (err) { /* 忽略 */ }
        });
        // 没有单独设定过倍速的句子，同步更新行内滑块与数值，保持界面与实际一致
        root.querySelectorAll("[data-line-slider]").forEach(function (sl) {
          var i = parseInt(sl.getAttribute("data-line-slider"), 10);
          var own = parseFloat(lineRates[i]);
          if (isFinite(own) && own >= 0.5 && own <= 2) return;
          syncLineUi(i);
        });
        setHint("语速已调为 " + player.rate.toFixed(2) + "x" +
          (loopLine >= 0 ? "；当前单句循环仍按该句自己的倍速" : "，整卷原音、本篇与逐句都会生效"), "");
      });
    }

    var originalChip = root.querySelector("#originalChip");
    if (originalChip) {
      originalChip.addEventListener("click", function () {
        if (bulkRate) { bulkRate.value = "1"; }
        applyBulkRate(1);
      });
    }
    var slowChip = root.querySelector("#slowChip");
    if (slowChip) {
      slowChip.addEventListener("click", function () {
        if (bulkRate) { bulkRate.value = "0.6"; }
        applyBulkRate(0.6);
      });
    }

    // 每句独立的倍速 / 单句循环 / 遍数 /「全部设为」批量写入
    function syncLoopUi() {
      root.querySelectorAll("[data-line-loop]").forEach(function (b) {
        var i = parseInt(b.getAttribute("data-line-loop"), 10);
        var on = !!lineLoops[i];
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
      root.querySelectorAll("[data-tp-loop]").forEach(function (b) {
        b.classList.toggle("active", parseInt(b.getAttribute("data-tp-loop"), 10) === passLoop);
      });
    }
    function syncLineUi(i) {
      var sl = root.querySelector('[data-line-slider="' + i + '"]');
      var val = root.querySelector('[data-line-val="' + i + '"]');
      var rt = lineRate(i);
      if (sl) { sl.value = rt.toFixed(2); }
      if (val) { val.textContent = rateLabel(rt); }
    }
    function activeClipFor(i) {
      var hit = passageOf(i);
      return hit ? clipAudio(hit.pi) : null;
    }
    function isPlayingLine(i) {
      var a = activeClipFor(i);
      return !!a && !a.paused && player.idx === i;
    }
    root.querySelectorAll("[data-line-slider]").forEach(function (sl) {
      sl.addEventListener("input", function () {
        var i = parseInt(sl.getAttribute("data-line-slider"), 10);
        var v = parseFloat(sl.value);
        if (!isFinite(v)) { return; }
        v = Math.min(2, Math.max(0.5, Math.round(v * 20) / 20));
        lineRates[i] = v;
        syncLineUi(i);
        saveLineCtl();
        // 循环/播放中改倍速：playbackRate 实时改，立即生效
        if (isPlayingLine(i)) {
          var a = activeClipFor(i);
          try { a.playbackRate = v; } catch (e) { /* 忽略 */ }
        }
        setHint("第 " + (i + 1) + " 句倍速 " + rateLabel(v) +
          (isPlayingLine(i) ? "（已即时生效）" : "，点「播放这句」生效"), "");
      });
    });
    root.querySelectorAll("[data-line-loop]").forEach(function (b) {
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        var i = parseInt(b.getAttribute("data-line-loop"), 10);
        lineLoops[i] = !lineLoops[i];
        if (!lineLoops[i] && loopLine === i) { loopLine = -1; }
        syncLoopUi();
        saveLineCtl();
        setHint(lineLoops[i]
          ? "第 " + (i + 1) + " 句循环已开启，共 " + lineRepsOf(i) + " 遍"
          : "第 " + (i + 1) + " 句循环已关闭", "");
      });
    });
    root.querySelectorAll("[data-line-reps]").forEach(function (sel) {
      sel.addEventListener("change", function () {
        var i = parseInt(sel.getAttribute("data-line-reps"), 10);
        var numIn = root.querySelector('[data-line-reps-custom="' + i + '"]');
        var v;
        if (sel.value === "custom") {
          if (numIn) { numIn.hidden = false; }
          v = parseInt(numIn ? numIn.value : 1, 10);
          if (!isFinite(v) || v < 1 || v > 99) { v = 1; }
          if (numIn) { numIn.value = v; }
        } else {
          v = parseInt(sel.value, 10);
          if (!isFinite(v) || v < 1 || v > 99) { v = 1; }
          if (numIn) { numIn.hidden = true; }
        }
        lineReps[i] = v;
        if (lineLoops[i]) { loopTotal = v; }
        saveLineCtl();
        setHint("第 " + (i + 1) + " 句循环遍数设为 " + v + " 遍", "");
      });
    });
    // 自定义遍数：直接输入 / 调整数字即时生效
    root.querySelectorAll("[data-line-reps-custom]").forEach(function (numIn) {
      function applyCustom() {
        var i = parseInt(numIn.getAttribute("data-line-reps-custom"), 10);
        var v = parseInt(numIn.value, 10);
        if (!isFinite(v) || v < 1 || v > 99) { v = 1; }
        numIn.value = v;
        lineReps[i] = v;
        if (lineLoops[i]) { loopTotal = v; }
        saveLineCtl();
        setHint("第 " + (i + 1) + " 句循环遍数设为 " + v + " 遍", "");
      }
      numIn.addEventListener("change", applyCustom);
      numIn.addEventListener("input", applyCustom);
    });
    // 控件区 + 校准面板的点击/拖动/键盘事件不要冒泡到整句（否则会误触发播放）
    root.querySelectorAll(".line-ctl, .calib-panel").forEach(function (box) {
      box.addEventListener("click", function (e) { e.stopPropagation(); });
      box.addEventListener("mousedown", function (e) { e.stopPropagation(); });
      box.addEventListener("keydown", function (e) { e.stopPropagation(); });
    });

    // ---- 句界校准面板 ----
    function currentAudioTime() {
      var a = activeClip() || root.querySelector("#origAudio");
      return a && isFinite(a.currentTime) ? a.currentTime : null;
    }
    function boundSourceText(i) {
      if (getBound(set.id, i)) return "已校准";
      var lb = set.lineBounds && set.lineBounds[i];
      return (lb && isFinite(lb[0]) && isFinite(lb[1])) ? "实测句界" : "按句长估算";
    }
    function openCalib(i, open) {
      var panel = root.querySelector('[data-calib-panel="' + i + '"]');
      if (!panel) return;
      panel.hidden = !open;
      if (open) {
        var sIn = root.querySelector('[data-calib-s="' + i + '"]');
        var eIn = root.querySelector('[data-calib-e="' + i + '"]');
        var cb = getBound(set.id, i);
        var lb = set.lineBounds && set.lineBounds[i];
        var sVal = cb ? cb.s : (lb && isFinite(lb[0]) ? lb[0] : 0);
        var eVal = cb ? cb.e : (lb && isFinite(lb[1]) ? lb[1] : 0);
        if (sIn) sIn.value = Number(sVal).toFixed(2);
        if (eIn) eIn.value = Number(eVal).toFixed(2);
        var src = root.querySelector('[data-calib-src="' + i + '"]');
        if (src) src.textContent = "当前：" + boundSourceText(i);
      }
    }
    root.querySelectorAll("[data-line-calib]").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = parseInt(b.getAttribute("data-line-calib"), 10);
        var panel = root.querySelector('[data-calib-panel="' + i + '"]');
        openCalib(i, panel && panel.hidden);
      });
    });
    root.querySelectorAll("[data-calib-mark]").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = parseInt(b.getAttribute("data-calib-mark"), 10);
        var field = b.getAttribute("data-field");
        var t = currentAudioTime();
        if (t === null) { setHint("请先播放音频，再把进度拖到对应位置", "warn"); return; }
        var input = root.querySelector('[data-calib-' + field + '="' + i + '"]');
        if (input) { input.value = t.toFixed(2); input.focus(); }
        setHint("已填入第 " + (i + 1) + " 句" + (field === "s" ? "起点" : "终点") + "：" + t.toFixed(2) + "s", "");
      });
    });
    root.querySelectorAll("[data-calib-save]").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = parseInt(b.getAttribute("data-calib-save"), 10);
        var s = parseFloat((root.querySelector('[data-calib-s="' + i + '"]') || {}).value);
        var e = parseFloat((root.querySelector('[data-calib-e="' + i + '"]') || {}).value);
        if (!isFinite(s) || !isFinite(e) || s < 0 || e <= s) {
          setHint("起点/终点无效：需满足 0 ≤ 起点 < 终点", "warn");
          return;
        }
        setBound(set.id, i, s, e);
        var btn = root.querySelector('[data-line-calib="' + i + '"]');
        if (btn) { btn.classList.add("on"); btn.textContent = "已校准"; }
        var src = root.querySelector('[data-calib-src="' + i + '"]');
        if (src) src.textContent = "当前：已校准";
        setHint("第 " + (i + 1) + " 句句界已校准为 " + s.toFixed(2) + "–" + e.toFixed(2) + "s，播放按此定位", "ok");
        UI().toast("第 " + (i + 1) + " 句已校准并保存", "success");
      });
    });
    root.querySelectorAll("[data-calib-clear]").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = parseInt(b.getAttribute("data-calib-clear"), 10);
        clearBound(set.id, i);
        var btn = root.querySelector('[data-line-calib="' + i + '"]');
        if (btn) { btn.classList.remove("on"); btn.textContent = "校准"; }
        openCalib(i, true);
        setHint("第 " + (i + 1) + " 句已恢复为" + boundSourceText(i), "");
      });
    });

    function applyBulkRate(v) {
      v = Math.min(2, Math.max(0.5, Math.round(v * 20) / 20));
      (set.lines || []).forEach(function (line, i) {
        lineRates[i] = v;
        syncLineUi(i);
        if (isPlayingLine(i)) {
          var a = activeClipFor(i);
          try { a.playbackRate = v; } catch (e) { /* 忽略 */ }
        }
      });
      saveLineCtl();
      // 批量语速同时作为全局语速，让「播放本篇 / 整卷原音」也跟随同一个值
      player.rate = v;
      root.querySelectorAll(".tp-audio").forEach(function (a) {
        if (a.paused) return;
        try { a.playbackRate = v; } catch (e) { /* 忽略 */ }
      });
      var rv = root.querySelector("#rateVal");
      if (rv) { rv.textContent = player.rate.toFixed(2) + "x"; }
      var rr = root.querySelector("#rateRange");
      if (rr) { rr.value = String(Math.round(player.rate * 100)); }
      var oaB = root.querySelector("#origAudio");
      if (oaB) { try { oaB.playbackRate = player.rate; } catch (e) { /* 忽略 */ } }
      var bv = root.querySelector("#bulkRateVal");
      if (bv) { bv.textContent = rateLabel(v); }
      setHint("已把全部 " + (set.lines || []).length + " 句设为 " + rateLabel(v) + "（之后各句仍可单独调整）", "");
    }
    var bulkRate = root.querySelector("#bulkRate");
    if (bulkRate) {
      bulkRate.addEventListener("input", function () {
        var bv = root.querySelector("#bulkRateVal");
        var v = parseFloat(bulkRate.value);
        if (bv && isFinite(v)) { bv.textContent = rateLabel(v); }
      });
    }
    var bulkApply = root.querySelector("#bulkApply");
    if (bulkApply) {
      bulkApply.addEventListener("click", function () { applyBulkRate(parseFloat(bulkRate.value)); });
    }
    var bulk06 = root.querySelector("#bulkQuick06");
    if (bulk06) {
      bulk06.addEventListener("click", function () {
        if (bulkRate) { bulkRate.value = "0.6"; }
        applyBulkRate(0.6);
      });
    }
    var bulk08 = root.querySelector("#bulkQuick08");
    if (bulk08) {
      bulk08.addEventListener("click", function () {
        if (bulkRate) { bulkRate.value = "0.8"; }
        applyBulkRate(0.8);
      });
    }
    var bulk1 = root.querySelector("#bulkQuick1");
    if (bulk1) {
      bulk1.addEventListener("click", function () {
        if (bulkRate) { bulkRate.value = "1"; }
        applyBulkRate(1);
      });
    }
    root.querySelectorAll("[data-tp-loop]").forEach(function (b) {
      b.addEventListener("click", function () {
        var pi = parseInt(b.getAttribute("data-tp-loop"), 10);
        passLoop = passLoop === pi ? -1 : pi;
        syncLoopUi();
        setHint(passLoop >= 0
          ? "本篇循环已开启：播完第 " + (passLoop + 1) + " 篇自动从头重播"
          : "本篇循环已关闭", "");
      });
    });

    // 每篇独立播放器：播放/暂停/进度/时长只作用本篇
    function passageOf(i) {
      for (var k = 0; k < passages.length; k++) {
        if (i >= passages[k].from && i <= passages[k].to) { return { p: passages[k], pi: k }; }
      }
      return null;
    }
    function syncClipBtn(pi) {
      var b = root.querySelector('[data-tp-play="' + pi + '"]');
      var a = clipAudio(pi);
      if (b && a) { b.textContent = a.paused ? "播放本篇" : "暂停"; }
    }
    // 句尾淡出后再暂停/跳转。设备（尤其蓝牙耳机、部分手机）有 100~300ms 的输出延迟，
    // 到句界立刻 pause() 会把末词的尾音吞掉，听感就是「最后一个词被切断」。
    // 这里在句界处先做一个短淡出（70ms），淡完再暂停，等于多给设备一点缓冲。
    // 句界数据已保证句尾静音，淡出只发生在静音里，不会吃掉末词。
    function cancelTailStop(a) {
      if (a.__tailTimer) { clearInterval(a.__tailTimer); a.__tailTimer = null; }
      if (a.__tailStop) {
        try { a.volume = (a.__tailVol == null ? 1 : a.__tailVol); } catch (e) { /* 忽略 */ }
      }
      a.__tailStop = false;
    }
    function tailFadeStop(a, after, hardStop) {
      if (a.__tailStop) { return; }
      a.__tailStop = true;
      var v0 = 1;
      try { v0 = a.volume; } catch (e) { /* 忽略 */ }
      a.__tailVol = v0;
      var t0 = Date.now();
      a.__tailTimer = setInterval(function () {
        var k = (Date.now() - t0) / 70;
        // 硬上限：即使定时器被拖慢，也不能播过 hardStop（避免带出下一句开头）
        var over = hardStop && a.currentTime >= hardStop;
        if (k >= 1 || over) {
          clearInterval(a.__tailTimer);
          a.__tailTimer = null;
          try { a.volume = v0; } catch (e) { /* 忽略 */ }
          a.__tailStop = false;
          if (typeof after === "function") { after(); }
          else { try { a.pause(); } catch (e) { /* 忽略 */ } }
        } else {
          try { a.volume = Math.max(0, v0 * (1 - k)); } catch (e) { /* 忽略 */ }
        }
      }, 25);
    }
    function seekThenPlay(a, startAt, rate) {
      cancelTailStop(a);
      var want = Math.max(0, startAt || 0);
      var retriedAbort = false, retriedMuted = false;
      function align() {
        try {
          var d = a.duration;
          var t = (isFinite(d) && d > 0) ? Math.min(want, Math.max(0, d - 0.15)) : want;
          // 阈值收紧到 60ms：之前的 250ms 容差会让「上一句停在句尾、再点下一句」时
          // 判定为「位置已对」而不重新定位，听感上就是从上一句末尾接着播。
          if (Math.abs((a.currentTime || 0) - t) > 0.06) {
            markInternalSeek();
            a.currentTime = t;
          }
        } catch (e) { /* 忽略 */ }
      }
      function describe(err) {
        var code = err && err.name ? err.name : "Error";
        var msg = (err && err.message) ? err.message : "未知原因";
        var me = "";
        try { if (a.error) { me = " / 媒体错误码 " + a.error.code; } } catch (e) { /* 忽略 */ }
        var src = "";
        try { src = (a.currentSrc || a.getAttribute("src") || "").split("/").pop(); } catch (e) { /* 忽略 */ }
        return code + "：" + msg + me + "（readyState " + a.readyState + "，networkState " + a.networkState +
          "，文件 " + src + "）";
      }
      function attempt(muted) {
        try { if (muted) { a.muted = true; } } catch (e) { /* 忽略 */ }
        var pr;
        try { pr = a.play(); } catch (e) { onFail(e); return; }
        if (pr && pr.then) {
          pr.then(function () {
            if (muted) {
              try { a.muted = false; } catch (e) { /* 忽略 */ }
              setHint("已开始播放（兼容模式：静音启动后恢复声音）", "");
            }
            align();
          }, onFail);
        } else {
          align();
        }
      }
      function onFail(err) {
        var code = err && err.name ? err.name : "Error";
        // AbortError 表示这次 play() 被 pause() 打断，最常见的原因是用户又点了别的句子、
        // 或点了暂停、或别的篇开始播放（pauseClips 会把所有篇暂停）。这属于正常操作，
        // 不能当成播放失败弹提示，否则连点两句就会看到「播放失败」。
        if (code === "AbortError") {
          var isPaused = true;
          try { isPaused = a.paused; } catch (e) { /* 忽略 */ }
          if (isPaused) { return; }
        }
        // AbortError：定位/暂停打断了这次 play()，普通重试一次即可
        if (code === "AbortError" && !retriedAbort) {
          retriedAbort = true;
          attempt(false);
          return;
        }
        // NotAllowedError：浏览器拦了有声自动播放，用静音再试一次（几乎都能过）
        if ((code === "NotAllowedError" || code === "NotSupportedError") && !retriedMuted) {
          retriedMuted = true;
          attempt(true);
          return;
        }
        var detail = describe(err);
        try { console.error("[听力播放失败]", detail, a); } catch (e) { /* 忽略 */ }
        var cap = "";
        try { cap = "，本浏览器支持 mp3：" + (a.canPlayType("audio/mpeg") || "否"); } catch (e) { /* 忽略 */ }
        setHint("播放失败 —— " + detail + cap + "（请把这整段文字发给我）", "warn");
        UI().toast("播放失败：" + detail, "error");
      }
      try { a.playbackRate = rate; } catch (e) { /* 忽略 */ }
      if (a.readyState >= 1) { align(); } else {
        // 元数据还没到：先按目标位置预置（有的浏览器此时不允许，忽略即可）
        try { if (want > 0) { markInternalSeek(); a.currentTime = want; } } catch (e) { /* 忽略 */ }
      }
      var pr;
      try { pr = a.play(); } catch (e) { onFail(e); return; }
      var once = function () {
        a.removeEventListener("playing", once);
        a.removeEventListener("seeked", once);
        a.removeEventListener("loadedmetadata", once);
        align();
      };
      a.addEventListener("playing", once);
      a.addEventListener("seeked", once);
      a.addEventListener("loadedmetadata", once);
      if (pr && pr.then) { pr.then(null, onFail); } else { align(); }
    }
    var startGuard = 0;
    function playClipAt(pi, i) {
      var p = passages[pi];
      var a = clipAudio(pi);
      if (!p || !a) { setHint("本篇音频还没准备好，请刷新后重试", "warn"); return; }
      var t = clipTiming(p, i);
      UI().stopSpeak();
      pauseClips();
      var oa = root.querySelector("#origAudio");
      if (oa && !oa.paused) { oa.pause(); }
      // 用这一句自己的循环开关与遍数
      if (lineLoops[i]) {
        loopLine = i;
        loopDone = 0;
        loopTotal = lineRepsOf(i);
      } else {
        loopLine = -1;
        loopTotal = 1;
      }
      var max = (isFinite(a.duration) && a.duration > 0) ? a.duration : (p.dur || 0);
      var startAt = Math.min(Math.max(0, t.start), Math.max(0, max - 0.2));
      player.idx = i;
      startGuard = Date.now() + 1500;
      highlightLine(i);
      syncLoopUi();
      setHint("正在播放第 " + (i + 1) + " 句" + (t.custom ? "（已校准）" : "") + " · " + lineRate(i).toFixed(2) + "× · " +
        t.start.toFixed(2) + "–" + t.end.toFixed(2) + "s" +
        (lineLoops[i] ? " · 循环 " + loopTotal + " 遍" : ""), "");
      a.__wantRate = lineRate(i);
      seekThenPlay(a, startAt, lineRate(i));
    }
    root.querySelectorAll("[data-tp-play]").forEach(function (b) {
      b.addEventListener("click", function () {
        var pi = parseInt(b.getAttribute("data-tp-play"), 10);
        var a = clipAudio(pi);
        if (!a) { setHint("本篇音频还没准备好，请刷新后重试", "warn"); return; }
        if (!a.paused) { a.pause(); setHint("已暂停（本篇）", ""); return; }
        UI().stopSpeak();
        pauseClips();
        var oa = root.querySelector("#origAudio");
        if (oa && !oa.paused) { oa.pause(); }
        player.idx = -1;
        loopLine = -1;
        stopAt = null;
        // 本篇音频开头可能带「News report two」之类的报幕，整篇播放从第一句句界起，
        // 避免听感上「第一句对不上」；已播过的位置不打断。
        var pp = passages[pi];
        var fromAt = 0;
        if (pp) {
          var t0 = clipTiming(pp, pp.from);
          if (t0 && isFinite(t0.start) && t0.start > 0.05) { fromAt = t0.start; }
        }
        var cur = 0;
        try { cur = a.currentTime || 0; } catch (e) { cur = 0; }
        if (cur >= 0.05) { fromAt = cur; }
        setHint("正在播放本篇音频", "");
        a.__wantRate = player.rate;
        seekThenPlay(a, fromAt, player.rate);
      });
    });
    root.querySelectorAll(".tp-audio").forEach(function (a) {
      var pi = a.getAttribute("data-tp-audio");
      a.addEventListener("play", function () {
        cancelTailStop(a);
        // 统一按当前设置应用倍速：本篇/音频条原生播放键用全局语速，
        // 「播放这句」用该句自己的倍速（由调用方提前写入 __wantRate）。
        var want = (typeof a.__wantRate === "number") ? a.__wantRate : player.rate;
        a.__wantRate = null;
        try { a.playbackRate = want; } catch (err) { /* 忽略 */ }
        root.querySelectorAll(".tp-audio").forEach(function (x) {
          if (x !== a) { x.pause(); }
        });
        var oa = root.querySelector("#origAudio");
        if (oa && !oa.paused) { oa.pause(); }
        if (player.idx < 0) { stopAt = null; }
        syncClipBtn(pi);
        syncLoopUi();
        if (player.idx < 0) { setHint("正在播放本篇音频", ""); }
        else { startLineGuard(parseInt(pi, 10)); }
      });
      a.addEventListener("pause", function () {
        syncClipBtn(pi);
        if (a.__lineGuard) { clearInterval(a.__lineGuard); a.__lineGuard = null; }
      });
      a.addEventListener("seeking", function () {
        if (isInternalSeek()) { return; }
        if (loopLine >= 0) {
          loopLine = -1;
          syncLoopUi();
          setHint("已拖动进度，本次单句循环已取消（开关仍保留）", "");
        }
      });
      a.addEventListener("ended", function () {
        syncClipBtn(pi);
        if (a.__lineGuard) { clearInterval(a.__lineGuard); a.__lineGuard = null; }
        var piNow = parseInt(pi, 10);
        // 最后一句的句尾恰好等于音频总时长时，timeupdate 可能来不及触发单句循环，
        // 音频就已 ended。这里补上：若当前句仍在单句循环且遍数未满，跳回句首继续。
        var hit = player.idx >= 0 ? passageOf(player.idx) : null;
        if (hit && hit.pi === piNow && loopLine === player.idx && loopTotal > 1) {
          // 防重入：若 checkLineProgress 已在处理本遍句尾（正在淡出），
          // ended 不应再计一遍，交给淡出回调跳回句首继续即可。
          if (a.__tailStop) { return; }
          if (loopDone < loopTotal - 1) {
            var t = clipTiming(hit.p, player.idx);
            loopDone += 1;
            markInternalSeek();
            try { a.currentTime = t.start; } catch (e) { /* 忽略 */ }
            setHint("第 " + (player.idx + 1) + " 句循环中：第 " + (loopDone + 1) + " / " + loopTotal + " 遍", "");
            var pr2 = a.play();
            if (pr2 && pr2.catch) { pr2.catch(function () { /* 忽略 */ }); }
          } else {
            setHint("第 " + (player.idx + 1) + " 句已循环 " + loopTotal + " 遍，自动停止", "ok");
            loopLine = -1;
            loopDone = 0;
          }
          return;
        }
        if (passLoop !== piNow) { return; }
        // 跳过片头报幕，回到本篇第一句句界
        var tLoop = (passages[piNow] && clipTiming(passages[piNow], passages[piNow].from)) || { start: 0 };
        player.idx = -1;
        loopLine = -1;
        setHint("本篇循环：已从头重新播放", "");
        seekThenPlay(a, Math.max(0, tLoop.start || 0), player.rate);
      });
      // 句界检查：timeupdate 的触发间隔在 Chrome 里可达 250ms，靠它判句尾会过冲，
      // 容易把下一句开头带出来。这里抽成函数，timeupdate 之外再用 40ms 定时器兜一层。
      function checkLineProgress(piNow) {
        if (a.paused) { return; }
        var hit = player.idx >= 0 ? passageOf(player.idx) : null;
        if (hit && hit.pi === piNow) {
          var t2 = clipTiming(hit.p, player.idx);
          // 刚点开这句的前 1.5 秒里，如果播放位置跑到了句界之前，立刻拉回，
          // 避免把上一句的尾音也播出来
          if (startGuard && Date.now() < startGuard && !a.seeking && t2.start > 0.05 && a.currentTime < t2.start - 0.2) {
            markInternalSeek();
            try { a.currentTime = t2.start; } catch (e) { /* 忽略 */ }
            return;
          }
          // 句界数据已保证句尾有 >=0.1s 静音，因此只在最后 60ms 做 70ms 淡出：
          // 淡出起点落在静音里，绝不会吃掉末词；淡完（end+10ms）再暂停，给设备留缓冲。
          var fadeFrom = Math.max(t2.start + 0.15, t2.end - 0.06);
          // 防重入：本遍句尾已触发淡出（__tailStop=true）时，timeupdate 与 40ms
          // 定时器仍会进来，但 currentTime 还停在句尾，不能重复给 loopDone 加 1，
          // 否则 5 遍会被瞬间数完、实际只播 2~3 遍。淡出回调跳回句首后才会重置。
          if (a.__tailStop) { return; }
          if (t2.end > t2.start && a.currentTime >= fadeFrom) {
            if (loopLine === player.idx && loopTotal > 1) {
              loopDone += 1;
              if (loopDone >= loopTotal) {
                tailFadeStop(a, null, t2.end + 0.02);
                setHint("第 " + (player.idx + 1) + " 句已循环 " + loopTotal + " 遍（" +
                  t2.start.toFixed(2) + "–" + t2.end.toFixed(2) + "s），自动停止", "ok");
                loopLine = -1;
                loopDone = 0;
              } else {
                // 循环重播也先淡出，避免每遍都切掉末词尾音
                tailFadeStop(a, function () {
                  markInternalSeek();
                  try { a.currentTime = t2.start; } catch (e) { /* 忽略 */ }
                  var prl = a.play();
                  if (prl && prl.catch) { prl.catch(function () { /* 忽略 */ }); }
                }, t2.end + 0.02);
                setHint("第 " + (player.idx + 1) + " 句循环中：第 " + (loopDone + 1) + " / " + loopTotal + " 遍", "");
              }
            } else {
              tailFadeStop(a, null, t2.end + 0.02);
              setHint("第 " + (player.idx + 1) + " 句播完（" + t2.start.toFixed(2) + "–" + t2.end.toFixed(2) + "s）", "ok");
              loopLine = -1;
            }
          }
        }
      }
      function startLineGuard(piNow) {
        if (a.__lineGuard) { clearInterval(a.__lineGuard); a.__lineGuard = null; }
        a.__lineGuard = setInterval(function () {
          if (a.paused || player.idx < 0) {
            clearInterval(a.__lineGuard);
            a.__lineGuard = null;
            return;
          }
          checkLineProgress(piNow);
        }, 40);
      }
      a.addEventListener("timeupdate", function () {
        checkLineProgress(parseInt(pi, 10));
        highlightLine(player.idx);
      });
      a.addEventListener("error", function () {
        setHint("本篇音频加载失败：" + (a.getAttribute("src") || ""), "warn");
      });
    });

    function playFromNode(el) {
      var i = parseInt(el.getAttribute("data-line") || el.getAttribute("data-line-play"), 10);
      if (isNaN(i)) return;
      var hit = passageOf(i);
      if (hit && hit.p.clip) { playClipAt(hit.pi, i); return; }
      if (useOrigAudio) { playOrigAt(i); return; }
      playLine(i);
    }
    root.querySelectorAll("[data-line]").forEach(function (el) {
      el.addEventListener("click", function () { playFromNode(el); });
      el.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); playFromNode(el); }
      });
    });
    root.querySelectorAll("[data-line-play]").forEach(function (b) {
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        playFromNode(b);
      });
    });

    syncLoopUi();
    if (player.idx >= 0) {
      if (useOrigAudio) highlightLine(player.idx);
      else highlight(player.idx);
    }
  }

  // 整页展开：让某一篇铺满整个视口，句子不再挤在卡片里滚动。
  // 不移动 DOM 节点，仍保留在原 root 下，原有事件绑定与 root.querySelector 全部照常工作。
  function closeFullView() {
    if (!fullView) return;
    var v = fullView;
    fullView = null;
    try {
      if (v.section) v.section.classList.remove("tp-full");
      (v.ancestors || []).forEach(function (el) { el.classList.remove("tp-full-ancestor"); });
      if (v.backdrop && v.backdrop.parentNode) v.backdrop.parentNode.removeChild(v.backdrop);
      document.body.classList.remove("tp-full-open");
      if (v.escHandler) document.removeEventListener("keydown", v.escHandler);
      if (v.btn) {
        v.btn.textContent = "整页展开";
        v.btn.classList.remove("active");
      }
    } catch (e) { /* 忽略清理异常 */ }
  }
  function openFullView(pi, btn) {
    closeFullView();
    var sec = document.querySelector('[data-tp="' + pi + '"]');
    if (!sec) return;
    // 祖先上的 backdrop-filter / transform / filter 会制造固定定位包含块，
    // 导致 position:fixed 被限制在卡片内并被裁切；展开期间临时解除这些属性。
    var ancestors = [];
    var p = sec.parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      if (p.classList) { p.classList.add("tp-full-ancestor"); ancestors.push(p); }
      p = p.parentElement;
    }
    var backdrop = document.createElement("div");
    backdrop.className = "tp-full-backdrop";
    document.body.appendChild(backdrop);
    sec.classList.add("tp-full");
    document.body.classList.add("tp-full-open");
    var esc = function (e) { if (e.key === "Escape") closeFullView(); };
    document.addEventListener("keydown", esc);
    fullView = { section: sec, backdrop: backdrop, btn: btn, escHandler: esc, ancestors: ancestors };
    btn.textContent = "退出整页";
    btn.classList.add("active");
    var body = sec.querySelector(".tp-body");
    if (body) body.scrollTop = 0;
  }

  function render(root) {
    closeFullView();
    loadAudioStore();
    if (!ui.exam) { renderGrid(root); return; }
    var entry = examEntry(ui.exam);
    if (!entry) { ui.exam = null; ui.mode = null; ui.setId = null; renderGrid(root); return; }
    ui.setId = entry.setId || null;
    if (ui.mode === "intensive") {
      if (!entry.set || !(entry.set.lines || []).length) renderIntensiveNoText(root, entry);
      else renderIntensive(root, entry);
      return;
    }
    if (entry.set) { renderDetail(root, entry.set); return; }
    renderOnlineFull(root, entry);
  }

  function destroy() {
    stopAll();
    ui.setId = null;
    ui.exam = null;
    ui.mode = null;
    draft = {};
    revealed = false;
    sourceMode = "tts";
    loopLine = -1;
    passLoop = -1;
  }

  CET.views = CET.views || {};
  CET.views.listening = {
    title: "听力练习", render: render, destroy: destroy,
    _parseAudioName: parseAudioName, _startBatch: startBatchImport
  };
})();
