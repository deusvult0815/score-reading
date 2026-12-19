/* 弦樂練琴室 v1.3.1 — Practice UI, IndexedDB Library, On-Score Tempo Curve, Ramp Loop & Tap-to-Conduct */
(function (global) {
  'use strict';

  const NS = global.ScoreStudio = global.ScoreStudio || {};
  const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

  function midiToName(midi) {
    if (typeof midi !== 'number') return '--';
    return NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
  }

  // =========================================================================
  // 1. IndexedDB Local Library (Zero Cloud Upload, 100% Private Local Storage)
  // =========================================================================
  const LocalLibrary = {
    dbName: 'StringPracticeStudioDB_v1',
    storeName: 'scores',
    db: null,
    memStore: new Map(),

    open() {
      return new Promise(resolve => {
        if (this.db) return resolve(this.db);
        try {
          if (!global.indexedDB) return resolve(null);
          const req = global.indexedDB.open(this.dbName, 1);
          req.onupgradeneeded = () => {
            try {
              const db = req.result;
              if (!db.objectStoreNames.contains(this.storeName)) {
                db.createObjectStore(this.storeName, { keyPath: 'id' });
              }
            } catch (_) {}
          };
          req.onsuccess = () => { this.db = req.result; resolve(this.db); };
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        } catch (_) {
          resolve(null);
        }
      });
    },

    async save(entry) {
      this.memStore.set(entry.id, entry);
      try {
        const db = await this.open();
        if (!db) return false;
        return await new Promise(resolve => {
          try {
            const tx = db.transaction(this.storeName, 'readwrite');
            tx.objectStore(this.storeName).put(entry);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
          } catch (_) { resolve(false); }
        });
      } catch (_) { return false; }
    },

    async list() {
      try {
        const db = await this.open();
        if (db) {
          const rows = await new Promise(resolve => {
            try {
              const tx = db.transaction(this.storeName, 'readonly');
              const req = tx.objectStore(this.storeName).getAll();
              req.onsuccess = () => resolve(req.result || []);
              req.onerror = () => resolve(null);
            } catch (_) { resolve(null); }
          });
          if (rows) {
            return rows.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
          }
        }
      } catch (_) {}
      return Array.from(this.memStore.values()).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    },

    async get(id) {
      try {
        const db = await this.open();
        if (db) {
          const row = await new Promise(resolve => {
            try {
              const tx = db.transaction(this.storeName, 'readonly');
              const req = tx.objectStore(this.storeName).get(id);
              req.onsuccess = () => resolve(req.result || null);
              req.onerror = () => resolve(null);
            } catch (_) { resolve(null); }
          });
          if (row) return row;
        }
      } catch (_) {}
      return this.memStore.get(id) || null;
    },

    async remove(id) {
      this.memStore.delete(id);
      try {
        const db = await this.open();
        if (!db) return;
        await new Promise(resolve => {
          try {
            const tx = db.transaction(this.storeName, 'readwrite');
            tx.objectStore(this.storeName).delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          } catch (_) { resolve(); }
        });
      } catch (_) {}
    }
  };

  // =========================================================================
  // 2. Application State
  // =========================================================================
  const audio = new NS.StringAudioEngine();

  const state = {
    score: null,
    viewMode: 'full',
    standMode: false,
    sidebarCollapsed: false,
    barsPerLineMode: 'auto',
    barsPerLine: 4,
    lastRenderWidth: 0,
    showTempoLane: true,
    showBall: true,
    metronomeOn: false,
    repeatsOn: true,
    autoScroll: true,

    // Global tempo & presets
    baseBpm: 72,
    tempoPct: 100,

    // Per-measure interactive curve arrays (indexed 0..numMeasures-1)
    measureTempo: [],   // % (55..145, default 100)
    measureBreath: [],  // seconds pause at end of measure (0..1.2, default 0)
    measureVol: [],     // % (50..140, default 100)
    selectedMeasure: 0,

    // A-B Loop + Count-in + Auto Speed Ramp
    loopEnabled: false,
    loopStart: 1,
    loopEnd: 4,
    countInBeats: 4,
    rampEnabled: false,
    rampStartPct: 65,
    rampTargetPct: 100,
    rampEvery: 2,
    rampStep: 5,
    rampLoopCounter: 0,
    rampCurrentPct: 65,

    // Playback scheduler state
    isPlaying: false,
    activeSeq: [],
    slotStarts: [],
    totalSeqBeats: 0,
    currentBeat: 0,
    schedulerTimer: null,
    rafId: null,
    horizonBeat: 0,
    horizonAudioTime: 0,
    visualAnchors: [], // { audioTime, beat, bpm, isCountIn, countInNum, isBreath }
    lastScrolledSys: -1,

    // Rendered SVG 2D measure map: measureIdx -> { mIdx, sysIdx, x, y, w, h }
    measureRects: new Map(),

    // Tap-to-Conduct Rubato Recorder
    tapMode: false,
    tapStartMeasure: 0,
    tapBeatCursor: 0,
    tapTimestamps: [],
    tapRecordedBeats: [], // { mIdx, bpmPct }

    // Step-by-Step Sustained Intonation Hold Mode (逐音長音對準)
    holdMode: false,
    holdEvents: [],
    holdCursor: 0,
    holdMuted: false,
    holdIncludeHarmony: false
  };

  // =========================================================================
  // 3. DOM References
  // =========================================================================
  const $ = id => document.getElementById(id);
  const els = {
    dragOverlay: $('drag-overlay'),
    pieceTitle: $('piece-title'),
    pieceMeta: $('piece-meta'),
    btnPlay: $('btn-play'),
    playIco: $('play-ico'),
    playTxt: $('play-txt'),
    btnStop: $('btn-stop'),
    pillMeasure: $('pill-measure'),
    pillPass: $('pill-pass'),
    beatDots: $('beat-dots'),
    pillBpm: $('pill-bpm'),
    fileInput: $('file-input'),
    btnOpenLibrary: $('btn-open-library'),
    libraryCount: $('library-count'),
    btnOpenTone: $('btn-open-tone'),
    btnStandMode: $('btn-stand-mode'),
    standBtnTxt: $('stand-btn-txt'),
    btnToggleSidebar: $('btn-toggle-sidebar'),
    sidebarToggleIco: $('sidebar-toggle-ico'),
    sidebarToggleTxt: $('sidebar-toggle-txt'),
    btnMobileTools: $('btn-mobile-tools'),
    btnCloseSidebarMobile: $('btn-close-sidebar-mobile'),
    standMiniMixer: $('stand-mini-mixer'),
    btnZoomOut: $('btn-zoom-out'),
    btnZoomIn: $('btn-zoom-in'),
    btnZoomAuto: $('btn-zoom-auto'),
    txtZoomBars: $('txt-zoom-bars'),

    slBaseBpm: $('sl-base-bpm'),
    valBaseBpm: $('val-base-bpm'),
    tempoPresets: $('tempo-presets'),
    btnLoopToggle: $('btn-loop-toggle'),
    inpLoopStart: $('inp-loop-start'),
    inpLoopEnd: $('inp-loop-end'),
    selCountIn: $('sel-countin'),
    btnRampToggle: $('btn-ramp-toggle'),
    rampConfig: $('ramp-config'),
    inpRampStart: $('inp-ramp-start'),
    inpRampTarget: $('inp-ramp-target'),
    inpRampEvery: $('inp-ramp-every'),
    inpRampStep: $('inp-ramp-step'),
    rampLiveBadge: $('ramp-live-badge'),

    btnTempoLane: $('btn-tempo-lane'),
    btnTapRubato: $('btn-tap-rubato'),
    btnDroneQuick: $('btn-drone-quick'),
    droneQuickNote: $('drone-quick-note'),
    btnMetro: $('btn-metro'),
    btnBall: $('btn-ball'),
    btnRepeats: $('btn-repeats'),

    workspace: $('workspace'),
    btnDemoAdagio: $('btn-demo-adagio'),
    btnDemoRepeat: $('btn-demo-repeat'),
    btnResetMixer: $('btn-reset-mixer'),
    mixerContainer: $('mixer-container'),

    stickyTopWrap: $('sticky-top-wrap'),
    inspMBadge: $('insp-m-badge'),
    tabInspSingle: $('tab-insp-single'),
    tabInspBatch: $('tab-insp-batch'),
    inspPanelSingle: $('insp-panel-single'),
    inspPanelBatch: $('insp-panel-batch'),
    inpBatchStart: $('inp-batch-start'),
    inpBatchEnd: $('inp-batch-end'),
    btnBatchUseLoop: $('btn-batch-use-loop'),
    btnBatchFromCur: $('btn-batch-from-cur'),
    btnBatchAll: $('btn-batch-all'),
    chkBatchUniform: $('chk-batch-uniform'),
    lblBatchT0: $('lbl-batch-t0'),
    slBatchT0: $('sl-batch-t0'),
    valBatchT0: $('val-batch-t0'),
    batchT1Wrap: $('batch-t1-wrap'),
    slBatchT1: $('sl-batch-t1'),
    valBatchT1: $('val-batch-t1'),
    chkBatchVol: $('chk-batch-vol'),
    batchVolWrap: $('batch-vol-wrap'),
    slBatchVol: $('sl-batch-vol'),
    valBatchVol: $('val-batch-vol'),
    btnBatchApply: $('btn-batch-apply'),
    btnBatchReset: $('btn-batch-reset'),
    slInspTempo: $('sl-insp-tempo'),
    valInspTempo: $('val-insp-tempo'),
    slInspBreath: $('sl-insp-breath'),
    valInspBreath: $('val-insp-breath'),
    slInspVol: $('sl-insp-vol'),
    valInspVol: $('val-insp-vol'),
    btnPinRit: $('btn-pin-rit'),
    btnPinPush: $('btn-pin-push'),
    btnPinBreath: $('btn-pin-breath'),
    btnPinReset: $('btn-pin-reset'),
    btnSetLoopA: $('btn-set-loop-a'),
    btnSetLoopB: $('btn-set-loop-b'),

    btnExportCfg: $('btn-export-cfg'),
    cfgInput: $('cfg-input'),

    tapBanner: $('tap-banner'),
    tapStatus: $('tap-status'),
    tapStartM: $('tap-start-m'),
    btnTapPad: $('btn-tap-pad'),
    btnTapApply: $('btn-tap-apply'),
    btnTapCancel: $('btn-tap-cancel'),
    btnNoteHold: $('btn-note-hold'),
    holdBanner: $('hold-banner'),
    holdPitchBig: $('hold-pitch-big'),
    holdFreqSub: $('hold-freq-sub'),
    holdPosMeta: $('hold-pos-meta'),
    btnHoldPrev: $('btn-hold-prev'),
    btnHoldNext: $('btn-hold-next'),
    btnHoldMute: $('btn-hold-mute'),
    btnHoldHarmony: $('btn-hold-harmony'),
    btnHoldExit: $('btn-hold-exit'),

    viewTabs: $('view-tabs'),
    btnClearCurve: $('btn-clear-curve'),
    btnTestSound: $('btn-test-sound'),
    txtStep: $('txt-step'),
    slScrub: $('sl-scrub'),
    txtTime: $('txt-time'),
    rehearsalBar: $('rehearsal-bar'),
    txtRoute: $('txt-route'),
    fallbackBanner: $('fallback-banner'),
    scoreWrap: $('score-wrap'),
    scoreCanvas: $('score-canvas'),
    measureHighlight: $('measure-highlight'),
    playheadLine: $('playhead-line'),
    orangeBall: $('orange-ball'),
    hitboxLayer: $('hitbox-layer'),
    tempoTrackLayer: $('tempo-track-layer'),
    txtIndexDiag: $('txt-index-diag'),
    txtPitchLive: $('txt-pitch-live'),
    txtNoteTotal: $('txt-note-total'),

    drawerBackdrop: $('drawer-backdrop'),
    drawerLibrary: $('drawer-library'),
    btnCloseLibrary: $('btn-close-library'),
    libraryList: $('library-list'),
    drawerTone: $('drawer-tone'),
    btnCloseTone: $('btn-close-tone'),

    selTimbre: $('sel-timbre'),
    slMasterVol: $('sl-master-vol'),
    valMasterVol: $('val-master-vol'),
    slWarmth: $('sl-warmth'),
    valWarmth: $('val-warmth'),
    slReverb: $('sl-reverb'),
    valReverb: $('val-reverb'),
    slGate: $('sl-gate'),
    valGate: $('val-gate'),
    slAttack: $('sl-attack'),
    valAttack: $('val-attack'),
    chkAutoscroll: $('chk-autoscroll'),
    btnDroneDrawer: $('btn-drone-drawer'),
    selDronePitch: $('sel-drone-pitch'),
    selDroneOct: $('sel-drone-oct'),
    slDroneVol: $('sl-drone-vol'),
    valDroneVol: $('val-drone-vol'),
    toast: $('toast')
  };

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2600);
  }

  function syncStickyOffset() {
    if (!els.stickyTopWrap) return;
    const h = Math.ceil(els.stickyTopWrap.getBoundingClientRect().height);
    if (h > 0) {
      document.documentElement.style.setProperty('--sticky-top', h + 'px');
    }
  }

  // =========================================================================
  // 4. Active Sequence, Tempo Curve Interpolation & Persistence
  // =========================================================================
  function rebuildActiveSequence() {
    if (!state.score) return;
    let seq;
    if (state.loopEnabled) {
      const s = Math.max(1, Math.min(state.score.meta.numMeasures, state.loopStart));
      const e = Math.max(s, Math.min(state.score.meta.numMeasures, state.loopEnd));
      seq = [];
      for (let m = s - 1; m < e; m++) {
        seq.push({ step: seq.length, measureIdx: m, measureNum: String(m + 1), pass: 1, label: `循環 m.${s}–${e}` });
      }
    } else {
      seq = state.repeatsOn ? state.score.repeatOrder : state.score.linearOrder;
    }

    state.activeSeq = seq;
    state.slotStarts = [];
    let acc = 0;
    seq.forEach(slot => {
      state.slotStarts.push(acc);
      acc += state.score.measureBeats[slot.measureIdx] || 4;
    });
    state.totalSeqBeats = Math.max(1, acc);
    els.slScrub.max = String(state.totalSeqBeats);

    if (state.loopEnabled) {
      els.txtRoute.textContent = `A–B 循環：m.${state.loopStart}–${state.loopEnd}（${seq.length} 小節）`;
    } else if (state.repeatsOn && state.score.meta.hasRepeatJumps) {
      els.txtRoute.textContent = `正式反覆路線：共 ${seq.length} 演出小節（譜面 ${state.score.meta.numMeasures} 小節）`;
    } else {
      els.txtRoute.textContent = `線性路線：m.1 → ${state.score.meta.numMeasures}（共 ${seq.length} 小節）`;
    }
  }

  function findSlotForBeat(seqBeat) {
    const seq = state.activeSeq;
    if (!seq.length || !state.score) return { slotIdx: 0, mIdx: 0, beatInM: 0, mBeats: 4, slot: { label: '' } };
    const clamped = Math.max(0, Math.min(state.totalSeqBeats - 1e-4, seqBeat));
    let lo = 0, hi = seq.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (state.slotStarts[mid] <= clamped) lo = mid;
      else hi = mid - 1;
    }
    const slot = seq[lo];
    const mIdx = slot.measureIdx;
    const mBeats = state.score.measureBeats[mIdx] || 4;
    const beatInM = Math.max(0, clamped - state.slotStarts[lo]);
    return { slotIdx: lo, mIdx, beatInM, mBeats, slot };
  }

  function getEffectiveGlobalPct() {
    if (state.loopEnabled && state.rampEnabled) {
      return state.rampCurrentPct;
    }
    return state.tempoPct;
  }

  function evaluateTempoAtBeat(seqBeat) {
    if (!state.score) {
      return { slotIdx: 0, mIdx: 0, beatInM: 0, mBeats: 4, slot: { label: '' }, bpm: state.baseBpm || 72, localPct: 100, volMult: 1 };
    }
    const info = findSlotForBeat(seqBeat);
    const mIdx = info.mIdx;
    const frac = Math.max(0, Math.min(1, info.beatInM / info.mBeats));
    // Hold exact measure tempo across the entire bar so fast 32nd-note passages at bar end never speed up early
    let localPct = state.measureTempo[mIdx] !== undefined ? state.measureTempo[mIdx] : 100;

    if (state.score.measureFermatas[mIdx] && frac > 0.45) {
      localPct *= 0.68;
    }

    const bpm = Math.max(5, Math.min(240, state.baseBpm * (getEffectiveGlobalPct() / 100) * (localPct / 100)));
    const volMult = (state.measureVol[mIdx] !== undefined ? state.measureVol[mIdx] : 100) / 100;
    return { ...info, bpm, localPct, volMult };
  }

  function integrateBeatSec(startBeat, durBeats) {
    const steps = Math.max(2, Math.min(10, Math.ceil(durBeats * 2)));
    const db = durBeats / steps;
    let sec = 0;
    for (let i = 0; i < steps; i++) {
      const ev = evaluateTempoAtBeat(startBeat + (i + 0.5) * db);
      sec += db * (60.0 / ev.bpm);
    }
    return sec;
  }

  function estimateTimeSecAtBeat(targetBeat) {
    const steps = Math.max(1, Math.min(120, Math.ceil(targetBeat)));
    const db = targetBeat / steps;
    let sec = 0;
    for (let i = 0; i < steps; i++) {
      const ev = evaluateTempoAtBeat((i + 0.5) * db);
      sec += db * (60.0 / ev.bpm);
    }
    return sec;
  }

  // Persistence in localStorage per score ID
  function savePracticeSettings() {
    if (!state.score) return;
    const payload = {
      version: '1.0',
      scoreId: state.score.meta.id,
      title: state.score.meta.title,
      baseBpm: state.baseBpm,
      tempoPct: state.tempoPct,
      measureTempo: state.measureTempo,
      measureBreath: state.measureBreath,
      measureVol: state.measureVol,
      loopEnabled: state.loopEnabled,
      loopStart: state.loopStart,
      loopEnd: state.loopEnd,
      countInBeats: state.countInBeats,
      rampEnabled: state.rampEnabled,
      rampStartPct: state.rampStartPct,
      rampTargetPct: state.rampTargetPct,
      rampEvery: state.rampEvery,
      rampStep: state.rampStep,
      partVol: audio.partVol,
      partMute: audio.partMute,
      partSolo: audio.partSolo
    };
    try {
      localStorage.setItem('sps_cfg_' + state.score.meta.id, JSON.stringify(payload));
    } catch (_) {}
  }

  function loadPracticeSettings(score) {
    const n = score.meta.numMeasures;
    state.measureTempo = Array(n).fill(100);
    state.measureBreath = Array(n).fill(0);
    state.measureVol = Array(n).fill(100);
    state.baseBpm = score.meta.baseTempo || 72;
    state.tempoPct = 100;
    state.loopEnabled = false;
    state.loopStart = 1;
    state.loopEnd = Math.min(4, n);
    state.rampEnabled = false;
    state.rampLoopCounter = 0;
    state.rampCurrentPct = state.rampStartPct;

    try {
      const raw = localStorage.getItem('sps_cfg_' + score.meta.id);
      if (raw) applyPracticeConfigObject(JSON.parse(raw), false);
    } catch (_) {}
  }

  function applyPracticeConfigObject(cfg, notify) {
    if (!cfg || !state.score) return;
    const n = state.score.meta.numMeasures;
    if (typeof cfg.baseBpm === 'number') state.baseBpm = Math.max(10, Math.min(180, cfg.baseBpm));
    if (typeof cfg.tempoPct === 'number') state.tempoPct = cfg.tempoPct;
    if (Array.isArray(cfg.measureTempo)) {
      for (let i = 0; i < Math.min(n, cfg.measureTempo.length); i++) {
        state.measureTempo[i] = Math.max(25, Math.min(150, Number(cfg.measureTempo[i]) || 100));
      }
    }
    if (Array.isArray(cfg.measureBreath)) {
      for (let i = 0; i < Math.min(n, cfg.measureBreath.length); i++) {
        state.measureBreath[i] = Math.max(0, Math.min(1.2, Number(cfg.measureBreath[i]) || 0));
      }
    }
    if (Array.isArray(cfg.measureVol)) {
      for (let i = 0; i < Math.min(n, cfg.measureVol.length); i++) {
        state.measureVol[i] = Math.max(50, Math.min(140, Number(cfg.measureVol[i]) || 100));
      }
    }
    if (typeof cfg.loopStart === 'number') state.loopStart = Math.max(1, Math.min(n, cfg.loopStart));
    if (typeof cfg.loopEnd === 'number') state.loopEnd = Math.max(state.loopStart, Math.min(n, cfg.loopEnd));
    if (typeof cfg.loopEnabled === 'boolean') state.loopEnabled = cfg.loopEnabled;
    if (typeof cfg.countInBeats === 'number') state.countInBeats = cfg.countInBeats;
    if (typeof cfg.rampEnabled === 'boolean') state.rampEnabled = cfg.rampEnabled;
    if (typeof cfg.rampStartPct === 'number') state.rampStartPct = cfg.rampStartPct;
    if (typeof cfg.rampTargetPct === 'number') state.rampTargetPct = cfg.rampTargetPct;
    if (typeof cfg.rampEvery === 'number') state.rampEvery = cfg.rampEvery;
    if (typeof cfg.rampStep === 'number') state.rampStep = cfg.rampStep;
    if (cfg.partVol) Object.assign(audio.partVol, cfg.partVol);
    if (cfg.partMute) Object.assign(audio.partMute, cfg.partMute);
    if (cfg.partSolo) Object.assign(audio.partSolo, cfg.partSolo);

    syncControlsFromState();
    rebuildActiveSequence();
    renderTempoCurveOverlay();
    if (notify) {
      savePracticeSettings();
      showToast('已套用練習設定檔');
    }
  }

  // =========================================================================
  // 5. 25ms Lookahead Scheduler + 60fps Interpolated Visual Playhead
  // =========================================================================
  const LOOKAHEAD_MS = 25;
  const SCHEDULE_HORIZON_SEC = 0.14;
  const STEP_SUBDIV = 0.125; // 1/8 beat resolution for clean note & tempo scheduling

  function pushAnchor(anchor) {
    state.visualAnchors.push(anchor);
    if (state.visualAnchors.length > 160) {
      state.visualAnchors.splice(0, state.visualAnchors.length - 100);
    }
  }

  function flashPartDot(partId, delayMs) {
    setTimeout(() => {
      ['dot-' + partId, 'mini-dot-' + partId].forEach(id => {
        const dot = $(id);
        if (!dot) return;
        dot.classList.add('speaking');
        clearTimeout(dot._t);
        dot._t = setTimeout(() => dot.classList.remove('speaking'), 150);
      });
    }, Math.max(0, delayMs));
  }

  function scheduleCountIn(atAudioTime, targetBeat) {
    const countBeats = state.countInBeats;
    if (countBeats <= 0) return atAudioTime;
    const ev = evaluateTempoAtBeat(targetBeat);
    const beatSec = 60.0 / ev.bpm;
    let t = atAudioTime;
    for (let c = 0; c < countBeats; c++) {
      audio.scheduleClick(t, c === 0, true);
      pushAnchor({
        audioTime: t,
        beat: targetBeat,
        bpm: ev.bpm,
        isCountIn: true,
        countInNum: c + 1,
        isBreath: false
      });
      t += beatSec;
    }
    return t;
  }

  function schedulerTick() {
    if (!state.isPlaying || !audio.ctx || !state.score) return;
    const now = audio.ctx.currentTime;
    const targetAudioTime = now + SCHEDULE_HORIZON_SEC;

    while (state.horizonAudioTime < targetAudioTime) {
      // Check end of sequence
      if (state.horizonBeat >= state.totalSeqBeats - 1e-5) {
        if (state.loopEnabled) {
          // Handle Auto Speed Ramp
          if (state.rampEnabled) {
            state.rampLoopCounter++;
            if (state.rampLoopCounter >= state.rampEvery) {
              state.rampLoopCounter = 0;
              state.rampCurrentPct = Math.min(state.rampTargetPct, state.rampCurrentPct + state.rampStep);
              updateRampBadgeUI();
            } else {
              updateRampBadgeUI();
            }
          }
          state.horizonBeat = 0;
          state.horizonAudioTime = scheduleCountIn(state.horizonAudioTime, 0);
        } else {
          // Stop cleanly once horizon plays out
          const remainMs = Math.max(60, (state.horizonAudioTime - now) * 1000 + 260);
          clearInterval(state.schedulerTimer);
          state.schedulerTimer = null;
          setTimeout(() => {
            if (state.isPlaying && state.horizonBeat >= state.totalSeqBeats - 1e-5) {
              stopPlayback(true);
            }
          }, remainMs);
          return;
        }
      }

      const bStart = state.horizonBeat;
      const ev = evaluateTempoAtBeat(bStart);
      const slotEndBeat = state.slotStarts[ev.slotIdx] + ev.mBeats;
      // Keep each scheduling chunk <= ~0.10s real time so ultra-slow practice (5-20 BPM) stays responsive & silky smooth
      const adaptiveStep = Math.max(0.015625, Math.min(STEP_SUBDIV, (ev.bpm / 60.0) * 0.10));
      const bNext = Math.min(slotEndBeat, bStart + adaptiveStep);
      const db = bNext - bStart;
      const stepSec = db * (60.0 / ev.bpm);
      const t0 = state.horizonAudioTime;

      pushAnchor({
        audioTime: t0,
        beat: bStart,
        bpm: ev.bpm,
        isCountIn: false,
        countInNum: 0,
        isBreath: false
      });

      // Metronome on integer beats
      const beatInMStart = ev.beatInM;
      const beatInMEnd = beatInMStart + db;
      const nearestInt = Math.ceil(beatInMStart - 1e-5);
      if (state.metronomeOn && nearestInt >= beatInMStart - 1e-5 && nearestInt < beatInMEnd - 1e-5) {
        const frac = (nearestInt - beatInMStart) / Math.max(1e-6, db);
        audio.scheduleClick(t0 + frac * stepSec, nearestInt === 0, false);
      }

      // Schedule notes in this measure falling in [beatInMStart, beatInMEnd)
      const mNotes = state.score.notesByMeasure[ev.mIdx] || [];
      for (let i = 0; i < mNotes.length; i++) {
        const n = mNotes[i];
        if (n.sb >= beatInMStart - 1e-5 && n.sb < beatInMEnd - 1e-5) {
          const frac = (n.sb - beatInMStart) / Math.max(1e-6, db);
          const noteT = Math.max(now + 0.004, t0 + Math.max(0, frac) * stepSec);
          const durSec = integrateBeatSec(bStart + (n.sb - beatInMStart), n.d);
          audio.scheduleNote(n, noteT, durSec, ev.volMult);
          flashPartDot(n.p, (noteT - now) * 1000);
        }
      }

      state.horizonAudioTime += stepSec;
      state.horizonBeat = bNext;

      // Expressive Breath Pause at end of measure
      if (Math.abs(bNext - slotEndBeat) < 1e-4) {
        const breathSec = state.measureBreath[ev.mIdx] || 0;
        if (breathSec > 0.01) {
          pushAnchor({
            audioTime: state.horizonAudioTime,
            beat: Math.max(0, bNext - 0.001),
            bpm: ev.bpm,
            isCountIn: false,
            countInNum: 0,
            isBreath: true
          });
          state.horizonAudioTime += breathSec;
        }
      }
    }
  }

  function getInterpolatedVisualState() {
    if (!state.isPlaying || !audio.ctx || state.visualAnchors.length === 0) {
      const ev = evaluateTempoAtBeat(state.currentBeat);
      return { beat: state.currentBeat, bpm: ev.bpm, isCountIn: false, countInNum: 0, isBreath: false };
    }
    const now = audio.ctx.currentTime;
    const arr = state.visualAnchors;
    let a = arr[0];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].audioTime <= now) {
        a = arr[i];
        break;
      }
    }
    if (a.isCountIn || a.isBreath) {
      return { beat: a.beat, bpm: a.bpm, isCountIn: a.isCountIn, countInNum: a.countInNum, isBreath: a.isBreath };
    }
    const dt = Math.max(0, Math.min(1.0, now - a.audioTime));
    const interpBeat = Math.min(state.totalSeqBeats - 1e-4, a.beat + dt * (a.bpm / 60.0));
    return { beat: interpBeat, bpm: a.bpm, isCountIn: false, countInNum: 0, isBreath: false };
  }

  function visualLoop() {
    if (!state.isPlaying) return;
    const vs = getInterpolatedVisualState();
    state.currentBeat = vs.beat;
    renderPlayheadVisuals(vs, state.autoScroll);
    state.rafId = requestAnimationFrame(visualLoop);
  }

  function startPlayback() {
    if (!state.score) return;
    if (state.tapMode) cancelTapRubato();
    if (state.holdMode) exitHoldMode();
    audio.init();
    if (state.isPlaying) {
      pausePlayback();
      return;
    }

    if (state.currentBeat >= state.totalSeqBeats - 0.05) {
      state.currentBeat = 0;
    }

    if (state.loopEnabled && state.rampEnabled && state.currentBeat === 0) {
      state.rampLoopCounter = 0;
      state.rampCurrentPct = state.rampStartPct;
      updateRampBadgeUI();
    }

    state.isPlaying = true;
    state.visualAnchors = [];
    state.horizonBeat = state.currentBeat;
    let tStart = audio.ctx.currentTime + 0.04;
    if (state.loopEnabled && state.countInBeats > 0 && state.currentBeat < 0.05) {
      tStart = scheduleCountIn(tStart, 0);
    }
    state.horizonAudioTime = tStart;

    updateTransportUI();
    clearInterval(state.schedulerTimer);
    schedulerTick();
    state.schedulerTimer = setInterval(schedulerTick, LOOKAHEAD_MS);
    cancelAnimationFrame(state.rafId);
    state.rafId = requestAnimationFrame(visualLoop);
  }

  function pausePlayback() {
    if (!state.isPlaying) return;
    state.isPlaying = false;
    clearInterval(state.schedulerTimer);
    state.schedulerTimer = null;
    cancelAnimationFrame(state.rafId);
    audio.stopAllVoices();
    updateTransportUI();
  }

  function stopPlayback(resetToZero) {
    state.isPlaying = false;
    clearInterval(state.schedulerTimer);
    state.schedulerTimer = null;
    cancelAnimationFrame(state.rafId);
    audio.stopAllVoices();
    state.visualAnchors = [];
    if (resetToZero) {
      state.currentBeat = 0;
      state.lastScrolledSys = -1;
      if (state.rampEnabled) {
        state.rampLoopCounter = 0;
        state.rampCurrentPct = state.rampStartPct;
        updateRampBadgeUI();
      }
    }
    updateTransportUI();
    if (!state.score) return;
    const ev = evaluateTempoAtBeat(state.currentBeat);
    renderPlayheadVisuals({ beat: state.currentBeat, bpm: ev.bpm, isCountIn: false, countInNum: 0, isBreath: false }, false);
  }

  function seekToBeat(beat, autoPlay) {
    if (!state.score) return;
    const clamped = Math.max(0, Math.min(state.totalSeqBeats - 0.01, beat));
    const wasPlaying = state.isPlaying;
    if (wasPlaying) {
      clearInterval(state.schedulerTimer);
      cancelAnimationFrame(state.rafId);
      audio.stopAllVoices();
    }
    state.currentBeat = clamped;
    state.visualAnchors = [];
    const ev = evaluateTempoAtBeat(clamped);
    renderPlayheadVisuals({ beat: clamped, bpm: ev.bpm, isCountIn: false, countInNum: 0, isBreath: false }, false);

    if (wasPlaying || autoPlay) {
      audio.init();
      state.isPlaying = true;
      state.horizonBeat = clamped;
      state.horizonAudioTime = audio.ctx.currentTime + 0.03;
      updateTransportUI();
      schedulerTick();
      state.schedulerTimer = setInterval(schedulerTick, LOOKAHEAD_MS);
      state.rafId = requestAnimationFrame(visualLoop);
    }
  }

  function seekToMeasureIdx(mIdx, autoPlay) {
    if (state.holdMode) {
      jumpHoldToMeasure(mIdx);
      return;
    }
    selectMeasure(mIdx);
    let slotIdx = state.activeSeq.findIndex(s => s.measureIdx === mIdx);
    if (slotIdx < 0 && state.loopEnabled) {
      // Clicked outside A-B loop: disable loop cleanly and jump
      state.loopEnabled = false;
      syncControlsFromState();
      rebuildActiveSequence();
      slotIdx = state.activeSeq.findIndex(s => s.measureIdx === mIdx);
    }
    if (slotIdx < 0) slotIdx = 0;
    seekToBeat(state.slotStarts[slotIdx], autoPlay);
  }

  function formatBpmText(bpm) {
    return (bpm < 30 ? bpm.toFixed(1) : String(Math.round(bpm))) + ' BPM';
  }

  function updateTransportUI() {
    els.playIco.textContent = state.isPlaying ? '⏸' : '▶';
    els.playTxt.textContent = state.isPlaying ? '暫停' : '播放';
    els.btnPlay.classList.toggle('playing', state.isPlaying);
  }

  function updateRampBadgeUI() {
    if (!state.rampEnabled) return;
    els.rampLiveBadge.textContent = `目前 ${state.rampCurrentPct}%（第 ${state.rampLoopCounter + 1}/${state.rampEvery} 輪）`;
  }

  // =========================================================================
  // 6. Per-System Multi-SVG Rendering (Fixes iPadOS 4096px Blank-Bottom Bug)
  //    & Dynamic Zoom-Reflow (Zoom In -> fewer bars/line; Zoom Out -> more)
  // =========================================================================
  const ZOOM_STEPS = [1, 2, 3, 4, 6];

  function isPhoneViewport() {
    return global.innerWidth <= 767;
  }

  function computeAutoBarsPerLine(stageWidth) {
    if (stageWidth < 460) return 2;
    if (stageWidth < 680) return 3;
    return 4;
  }

  function getEffectiveBarsPerLine(stageWidth) {
    if (state.barsPerLineMode === 'auto') {
      return computeAutoBarsPerLine(stageWidth);
    }
    return state.barsPerLine;
  }

  function updateZoomUI(effBpl) {
    const bpl = effBpl || state.barsPerLine;
    els.txtZoomBars.textContent = state.barsPerLineMode === 'auto'
      ? `自動 ${bpl}節`
      : `${bpl} 節/行`;
    els.btnZoomAuto.classList.toggle('active', state.barsPerLineMode === 'auto');
  }

  function renderScore() {
    if (!state.score) return;
    const canvas = els.scoreCanvas;
    const stageWidth = Math.max(260, Math.floor((els.scoreWrap.clientWidth || 340) - 14));
    state.lastRenderWidth = stageWidth;

    const effBpl = getEffectiveBarsPerLine(stageWidth);
    state.barsPerLine = effBpl;
    updateZoomUI(effBpl);

    const compactNames = stageWidth < 580;
    const built = NS.XmlParser.buildAbcSystems(
      state.score.meta,
      state.score.parts,
      state.score.abcMeasuresByPart,
      effBpl,
      compactNames
    );
    state.score.systemLayout = built.systemLayout;
    state.score.systems = built.systems;

    if (!global.ABCJS) {
      renderFallbackSvg(stageWidth);
      return;
    }

    els.fallbackBanner.classList.add('hidden');
    canvas.innerHTML = '';

    let failedCount = 0;
    built.systems.forEach((sys, sIdx) => {
      const block = document.createElement('div');
      block.className = 'abc-system-block';
      block.dataset.sysIdx = String(sIdx);
      block.dataset.startM = String(sys.startM);
      block.dataset.count = String(sys.count);
      canvas.appendChild(block);

      const sysAbc = state.viewMode === 'full'
        ? sys.fullAbc
        : (sys.partAbcs[state.viewMode] || sys.fullAbc);

      try {
        global.ABCJS.renderAbc(block, sysAbc, {
          responsive: 'resize',
          staffwidth: stageWidth,
          add_classes: true,
          paddingtop: sIdx === 0 ? 14 : 36,
          paddingbottom: 10,
          paddingleft: 6,
          paddingright: 6,
          wrap: null
        });
      } catch (e) {
        console.error('ABCJS system render error at sys ' + sIdx + ':', e);
        failedCount++;
        // Render only this single failed system as a fallback SVG instead of wiping the whole score!
        block.innerHTML = buildFallbackSystemSvg(sys, stageWidth);
      }
    });

    if (failedCount > 0) {
      els.fallbackBanner.textContent = `有 ${failedCount} 行五線譜遇特殊記號改以簡化模式顯示，其餘樂段與發聲皆正常運作。`;
      els.fallbackBanner.classList.remove('hidden');
    }

    requestAnimationFrame(() => {
      build2DMeasureIndex();
      const ev = evaluateTempoAtBeat(state.currentBeat);
      renderPlayheadVisuals({ beat: state.currentBeat, bpm: ev.bpm, isCountIn: false, countInNum: 0, isBreath: false }, false);
    });
  }

  function buildFallbackSystemSvg(sys, stageWidth) {
    const totalW = Math.max(280, stageWidth || 680);
    const sysH = 104;
    const padLeft = 10;
    const barW = Math.max(60, (totalW - padLeft * 2) / Math.max(1, sys.count));
    let svg = `<svg viewBox="0 0 ${totalW} ${sysH}" width="${totalW}" height="${sysH}" xmlns="http://www.w3.org/2000/svg">`;
    for (let ln = 0; ln < 5; ln++) {
      const yy = 42 + ln * 9;
      svg += `<line x1="${padLeft}" y1="${yy}" x2="${padLeft + sys.count * barW}" y2="${yy}" stroke="#CBC4B5" stroke-width="1"/>`;
    }
    for (let b = 0; b < sys.count; b++) {
      const mIdx = sys.startM + b;
      const x0 = padLeft + b * barW;
      const mBeats = state.score.measureBeats[mIdx] || 4;
      svg += `<g class="abcjs-fallback-bar abcjs-l0 abcjs-m${b}">`;
      svg += `<rect x="${x0}" y="34" width="${barW}" height="56" fill="transparent" stroke="#DDD7CB" stroke-width="1"/>`;
      const notes = (state.score.notesByMeasure[mIdx] || []).filter(n => state.viewMode === 'full' || n.p === state.viewMode);
      notes.forEach(n => {
        const pInfo = state.score.parts.find(p => p.id === n.p);
        const cx = x0 + 10 + (n.sb / mBeats) * Math.max(12, barW - 20);
        const norm = Math.max(0, Math.min(1, (n.k - 36) / 48));
        const cy = 82 - norm * 40;
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.2" fill="${pInfo ? pInfo.color : '#082038'}" opacity="0.88"/>`;
      });
      svg += `</g>`;
    }
    svg += `</svg>`;
    return svg;
  }

  function renderFallbackSvg(stageWidth) {
    els.fallbackBanner.textContent = '偵測到離線環境或外部五線譜引擎未載入，已自動切換至內建互動小節總譜模式（發聲引擎、小橘球、譜面調速與 A–B 循環仍完整運作）。';
    els.fallbackBanner.classList.remove('hidden');
    const canvas = els.scoreCanvas;
    canvas.innerHTML = '';

    state.score.systemLayout.forEach((sys, sIdx) => {
      const block = document.createElement('div');
      block.className = 'abc-system-block';
      block.dataset.sysIdx = String(sIdx);
      block.dataset.startM = String(sys.startM);
      block.dataset.count = String(sys.count);
      block.innerHTML = buildFallbackSystemSvg(sys, stageWidth);
      canvas.appendChild(block);
    });

    requestAnimationFrame(() => {
      build2DMeasureIndex();
      const ev = evaluateTempoAtBeat(state.currentBeat);
      renderPlayheadVisuals({ beat: state.currentBeat, bpm: ev.bpm, isCountIn: false, countInNum: 0, isBreath: false }, false);
    });
  }

  function build2DMeasureIndex() {
    state.measureRects.clear();
    if (!state.score) return;
    const wrap = els.scoreWrap;
    const wrapRect = wrap.getBoundingClientRect();
    const sl = wrap.scrollLeft;
    const st = wrap.scrollTop;

    const SPANNING_RE = /\babcjs-(slur|tie|crescendo|diminuendo|ending|decoration|lyric|annotation|staff-extra)\b/;

    const blocks = els.scoreCanvas.querySelectorAll('.abc-system-block');
    blocks.forEach((block, fallbackSysIdx) => {
      const svgEl = block.querySelector('svg');
      if (!svgEl) return;
      const sysIdx = parseInt(block.dataset.sysIdx, 10);
      const startM = parseInt(block.dataset.startM, 10) || 0;
      const count = parseInt(block.dataset.count, 10) || 0;

      const svgRect = svgEl.getBoundingClientRect();
      const sysWidth = Math.max(120, svgRect.width || wrapRect.width || 600);
      const sysLeft = svgRect.left - wrapRect.left + sl;
      const sysRight = sysLeft + sysWidth;

      // 1. Collect vertical barlines (.abcjs-bar) and cluster duplicates across multi-staff parts
      const rawBarXs = [];
      svgEl.querySelectorAll('.abcjs-bar').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.width <= 18 && r.height >= 12) {
          rawBarXs.push((r.left - wrapRect.left + sl) + r.width * 0.5);
        }
      });
      rawBarXs.sort((a, b) => a - b);
      const barXs = [];
      rawBarXs.forEach(bx => {
        if (!barXs.length || bx - barXs[barXs.length - 1] > 8) {
          barXs.push(bx);
        }
      });

      // Find right edge of clef/key/time signature (.abcjs-staff-extra) to anchor bar 1 if it starts with a centered whole rest
      let staffExtraRight = sysLeft;
      svgEl.querySelectorAll('.abcjs-staff-extra').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.width < sysWidth * 0.35) {
          const rx = r.right - wrapRect.left + sl;
          if (rx > staffExtraRight) staffExtraRight = rx;
        }
      });

      // 2. Collect measure boxes STRICTLY from atomic note/rest elements (eliminates cross-measure slur/hairpin bleed!)
      const groups = new Map();
      let sysY1 = Infinity, sysY2 = -Infinity;

      function ingestElement(el, strictAtomic) {
        const cls = el.getAttribute('class') || '';
        if (SPANNING_RE.test(cls)) return;
        const lm = cls.match(/abcjs-l(\d+)/);
        const mm = cls.match(/abcjs-m(\d+)/);
        if (!lm || !mm) return;
        const lVal = parseInt(lm[1], 10);
        const mVal = parseInt(mm[1], 10);
        const r = el.getBoundingClientRect();
        if (r.width <= 0 && r.height <= 0) return;

        const x1 = r.left - wrapRect.left + sl;
        const y1 = r.top - wrapRect.top + st;
        const x2 = x1 + r.width;
        const y2 = y1 + r.height;

        if (y1 < sysY1) sysY1 = y1;
        if (y2 > sysY2) sysY2 = y2;

        // Guard: in multi-bar rows, a single atomic note/rest can NEVER span > 80% of the entire system width
        if (count > 1 && r.width > sysWidth * 0.80) return;

        const key = lVal + ':' + mVal;
        if (!strictAtomic && groups.has(key)) return;

        if (!groups.has(key)) {
          groups.set(key, { l: lVal, m: mVal, x1, y1, x2, y2 });
        } else {
          const g = groups.get(key);
          if (x1 < g.x1) g.x1 = x1;
          if (y1 < g.y1) g.y1 = y1;
          if (x2 > g.x2) g.x2 = x2;
          if (y2 > g.y2) g.y2 = y2;
        }
      }

      svgEl.querySelectorAll('.abcjs-note[class*="abcjs-l"][class*="abcjs-m"], .abcjs-rest[class*="abcjs-l"][class*="abcjs-m"], .abcjs-fallback-bar[class*="abcjs-l"][class*="abcjs-m"]').forEach(el => {
        ingestElement(el, true);
      });

      // Fallback only if any measure had no .abcjs-note/.abcjs-rest
      if (groups.size < count) {
        svgEl.querySelectorAll('[class*="abcjs-l"][class*="abcjs-m"]').forEach(el => {
          ingestElement(el, false);
        });
      }

      // Also include staff lines in vertical bounds so highlight always wraps top-to-bottom cleanly
      svgEl.querySelectorAll('.abcjs-staff, .abcjs-bar').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.height > 4) {
          const y1 = r.top - wrapRect.top + st;
          const y2 = y1 + r.height;
          if (y1 < sysY1) sysY1 = y1;
          if (y2 > sysY2) sysY2 = y2;
        }
      });

      const sorted = Array.from(groups.values()).sort((a, b) => (a.l - b.l) || (a.m - b.m));
      if (!sorted.length) return;
      if (!isFinite(sysY1)) { sysY1 = sorted[0].y1; sysY2 = sorted[0].y2; }

      const limit = Math.min(count, sorted.length);

      // 3. Anchor first measure left edge cleanly after clef/key/time if it starts with a centered whole rest
      if (staffExtraRight > sysLeft + 8 && sorted[0].x1 > staffExtraRight + 16 && (limit === 1 || staffExtraRight < sorted[1].x1 - 24)) {
        sorted[0].x1 = staffExtraRight + 6;
      }

      // 4. Barline-snapped & strictly non-overlapping left-to-right partitioning (guarantees bar 1 NEVER covers whole row!)
      for (let k = 0; k < limit - 1; k++) {
        const cur = sorted[k];
        const nxt = sorted[k + 1];

        // If a freak outlier shifted cur.x1 past nxt.x1, recover cur.x1 cleanly from previous bar or staffExtraRight
        if (cur.x1 >= nxt.x1 - 8) {
          cur.x1 = (k === 0) ? (staffExtraRight + 6) : (sorted[k - 1].x2 + 2);
        }

        // Find the barline immediately preceding the next measure
        let splitBx = null;
        for (let bi = 0; bi < barXs.length; bi++) {
          const bx = barXs[bi];
          if (bx > cur.x1 + 10 && bx <= nxt.x1 + 4) {
            splitBx = bx;
          }
        }

        if (splitBx !== null) {
          cur.x2 = splitBx - 1;
          if (nxt.x1 > splitBx + 14) {
            // Pull next measure's left edge close to the barline (handles centered whole-rest bars cleanly)
            nxt.x1 = splitBx + 3;
          } else if (nxt.x1 < splitBx + 1) {
            nxt.x1 = splitBx + 1;
          }
        }

        // Hard mathematical non-overlap guarantee regardless of barline detection
        if (cur.x2 > nxt.x1 - 2) {
          cur.x2 = Math.max(cur.x1 + 16, nxt.x1 - 2);
        }
      }

      // Extend last measure cleanly to its closing barline if present
      const lastG = sorted[limit - 1];
      for (let bi = barXs.length - 1; bi >= 0; bi--) {
        const bx = barXs[bi];
        if (bx >= lastG.x2 - 4 && bx <= sysRight + 6) {
          lastG.x2 = bx;
          break;
        }
      }

      for (let k = 0; k < limit; k++) {
        const mIdx = startM + k;
        if (mIdx >= state.score.meta.numMeasures) break;
        const g = sorted[k];
        state.measureRects.set(mIdx, {
          mIdx,
          sysIdx: isNaN(sysIdx) ? fallbackSysIdx : sysIdx,
          isSysFirst: k === 0,
          x: Math.max(0, g.x1 - 2),
          y: Math.max(0, sysY1 - 4),
          w: Math.max(18, (g.x2 - g.x1) + 4),
          h: Math.max(36, (sysY2 - sysY1) + 8)
        });
      }
    });

    renderHitboxes();
    renderTempoCurveOverlay();
    els.txtIndexDiag.textContent = `分行獨立 SVG 索引：已鎖定 ${state.measureRects.size}/${state.score.meta.numMeasures} 小節（${blocks.length} 行 · 每行 ${state.barsPerLine} 節）`;
  }

  function renderHitboxes() {
    els.hitboxLayer.innerHTML = '';
    state.measureRects.forEach((r, mIdx) => {
      const box = document.createElement('div');
      box.className = 'measure-hitbox';
      if (state.loopEnabled && (mIdx + 1) >= state.loopStart && (mIdx + 1) <= state.loopEnd) {
        box.classList.add('loop-in');
      }
      if (mIdx === state.selectedMeasure) box.classList.add('selected-m');
      if (r.isSysFirst) box.classList.add('sys-first');
      box.style.left = r.x + 'px';
      box.style.top = r.y + 'px';
      box.style.width = r.w + 'px';
      box.style.height = r.h + 'px';
      box.dataset.mIdx = String(mIdx);
      box.title = `點擊選取第 ${mIdx + 1} 小節（播放中會即時跳轉；Shift+點擊設為循環終點）`;
      const tag = document.createElement('span');
      tag.className = 'm-tag';
      tag.textContent = String(mIdx + 1);
      box.appendChild(tag);
      box.addEventListener('click', e => {
        if (e.shiftKey) {
          const clickedM = mIdx + 1;
          if (clickedM < state.loopStart) {
            state.loopEnd = state.loopStart;
            state.loopStart = clickedM;
          } else {
            state.loopEnd = clickedM;
          }
          state.loopEnabled = true;
          syncControlsFromState();
          rebuildActiveSequence();
          renderHitboxes();
          savePracticeSettings();
          showToast(`已設定 A–B 循環：m.${state.loopStart}–${state.loopEnd}`);
          return;
        }
        // Only continue playing if already playing; stay paused when paused!
        seekToMeasureIdx(mIdx, false);
      });
      els.hitboxLayer.appendChild(box);
    });
  }

  // -------------------------------------------------------------------------
  // Direct On-Score Draggable Tempo Curve Overlay (Spatial Contiguity!)
  // -------------------------------------------------------------------------
  const LANE_H = 34;
  const LANE_BASE_Y = 15;
  function tempoPctToLaneY(pct) {
    // 150% -> 3px, 100% -> 15px (baseline), 25% -> 31px
    const clamped = Math.max(25, Math.min(150, pct));
    if (clamped >= 100) return LANE_BASE_Y - ((clamped - 100) / 50) * 12;
    return LANE_BASE_Y + ((100 - clamped) / 75) * 16;
  }
  function laneYToTempoPct(y) {
    if (y <= LANE_BASE_Y) {
      return Math.round(Math.max(100, Math.min(150, 100 + ((LANE_BASE_Y - y) / 12) * 50)));
    }
    return Math.round(Math.max(25, Math.min(100, 100 - ((y - LANE_BASE_Y) / 16) * 75)));
  }

  function buildSmoothSplinePath(pts) {
    if (pts.length === 0) return '';
    if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const cx = (p0.x + p1.x) * 0.5;
      d += ` C ${cx.toFixed(1)} ${p0.y.toFixed(1)}, ${cx.toFixed(1)} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
  }

  function renderTempoCurveOverlay() {
    els.tempoTrackLayer.innerHTML = '';
    if (!state.showTempoLane || state.measureRects.size === 0) return;

    // Group measures by system
    const bySys = new Map();
    state.measureRects.forEach(r => {
      if (!bySys.has(r.sysIdx)) bySys.set(r.sysIdx, []);
      bySys.get(r.sysIdx).push(r);
    });

    bySys.forEach((rects, sysIdx) => {
      rects.sort((a, b) => a.mIdx - b.mIdx);
      const minX = rects[0].x;
      const maxX = rects[rects.length - 1].x + rects[rects.length - 1].w;
      const laneTop = Math.max(4, rects[0].y - LANE_H - 2);
      const laneW = Math.max(60, maxX - minX);

      // SVG curve ribbon
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('class', 'tempo-lane-svg');
      svg.style.left = minX + 'px';
      svg.style.top = laneTop + 'px';
      svg.setAttribute('width', String(laneW));
      svg.setAttribute('height', String(LANE_H));

      // Subtle 100% baseline
      const baseLine = document.createElementNS(svgNS, 'line');
      baseLine.setAttribute('x1', '0');
      baseLine.setAttribute('y1', String(LANE_BASE_Y));
      baseLine.setAttribute('x2', String(laneW));
      baseLine.setAttribute('y2', String(LANE_BASE_Y));
      baseLine.setAttribute('stroke', '#D6CFC0');
      baseLine.setAttribute('stroke-width', '1');
      baseLine.setAttribute('stroke-dasharray', '3 3');
      svg.appendChild(baseLine);

      const curvePath = document.createElementNS(svgNS, 'path');
      curvePath.setAttribute('fill', 'none');
      curvePath.setAttribute('stroke', '#E0632B');
      curvePath.setAttribute('stroke-width', '2.2');
      curvePath.setAttribute('stroke-linecap', 'round');
      svg.appendChild(curvePath);
      els.tempoTrackLayer.appendChild(svg);

      const pts = rects.map(r => ({
        mIdx: r.mIdx,
        x: (r.x + r.w * 0.5) - minX,
        y: tempoPctToLaneY(state.measureTempo[r.mIdx] || 100)
      }));
      curvePath.setAttribute('d', buildSmoothSplinePath(pts));

      function updateSysSpline() {
        pts.forEach(p => { p.y = tempoPctToLaneY(state.measureTempo[p.mIdx] || 100); });
        curvePath.setAttribute('d', buildSmoothSplinePath(pts));
      }

      // Draggable node per measure
      rects.forEach((r, idx) => {
        const mIdx = r.mIdx;
        const pct = state.measureTempo[mIdx] || 100;
        const node = document.createElement('div');
        node.className = 'tempo-node';
        node.dataset.mIdx = String(mIdx);
        if (pct !== 100) node.classList.add('modified');
        if (mIdx === state.selectedMeasure) node.classList.add('selected');
        node.style.left = (r.x + r.w * 0.5) + 'px';
        node.style.top = (laneTop + tempoPctToLaneY(pct)) + 'px';
        node.title = `m.${mIdx + 1} 速度 ${pct}%（按住上下拖拉調整，連點兩下歸零）`;

        const lbl = document.createElement('span');
        lbl.className = 'tempo-node-label';
        lbl.textContent = pct + '%';
        node.appendChild(lbl);

        // Window-level pointer drag (never breaks if cursor moves fast, works on mouse/trackpad/touch)
        node.addEventListener('pointerdown', e => {
          e.preventDefault();
          e.stopPropagation();
          const startClientY = e.clientY;
          const startPct = state.measureTempo[mIdx] || 100;
          node.classList.add('dragging');
          selectMeasure(mIdx); // updates selection classes in-place WITHOUT destroying DOM!

          const onMove = ev => {
            ev.preventDefault();
            const dy = ev.clientY - startClientY;
            const nextPct = Math.round(Math.max(25, Math.min(150, startPct - dy * 1.4)));
            state.measureTempo[mIdx] = nextPct;
            node.style.top = (laneTop + tempoPctToLaneY(nextPct)) + 'px';
            lbl.textContent = nextPct + '%';
            node.title = `m.${mIdx + 1} 速度 ${nextPct}%（按住上下拖拉調整，連點兩下歸零）`;
            node.classList.toggle('modified', nextPct !== 100);
            updateSysSpline();
            syncInspectorUI();
          };

          const onUp = () => {
            node.classList.remove('dragging');
            global.removeEventListener('pointermove', onMove);
            global.removeEventListener('pointerup', onUp);
            global.removeEventListener('pointercancel', onUp);
            savePracticeSettings();
          };

          global.addEventListener('pointermove', onMove, { passive: false });
          global.addEventListener('pointerup', onUp);
          global.addEventListener('pointercancel', onUp);
        });

        node.addEventListener('dblclick', e => {
          e.preventDefault();
          e.stopPropagation();
          state.measureTempo[mIdx] = 100;
          node.style.top = (laneTop + tempoPctToLaneY(100)) + 'px';
          lbl.textContent = '100%';
          node.title = `m.${mIdx + 1} 速度 100%（按住上下拖拉調整，連點兩下歸零）`;
          node.classList.remove('modified');
          updateSysSpline();
          syncInspectorUI();
          savePracticeSettings();
          showToast(`m.${mIdx + 1} 速度已還原為 100%`);
        });

        els.tempoTrackLayer.appendChild(node);

        // Breath Pause Marker (∨) at right barline of measure
        const br = state.measureBreath[mIdx] || 0;
        if (br > 0.01) {
          const bm = document.createElement('div');
          bm.className = 'breath-marker';
          bm.style.left = (r.x + r.w - 4) + 'px';
          bm.style.top = (laneTop + LANE_BASE_Y) + 'px';
          bm.textContent = '∨ ' + br.toFixed(2) + 's';
          bm.title = `第 ${mIdx + 1} 小節尾氣口呼吸 ${br.toFixed(2)} 秒（點擊調整）`;
          bm.addEventListener('click', e => {
            e.stopPropagation();
            selectMeasure(mIdx);
          });
          els.tempoTrackLayer.appendChild(bm);
        }
      });
    });
  }

  function renderPlayheadVisuals(vs, allowScroll) {
    if (!state.score) return;
    const info = findSlotForBeat(vs.beat);
    const r = state.measureRects.get(info.mIdx);

    if (r) {
      const frac = Math.max(0, Math.min(1, info.beatInM / info.mBeats));
      const px = r.x + 8 + frac * Math.max(10, r.w - 16);
      const beatFrac = info.beatInM % 1;
      const bounce = vs.isCountIn || vs.isBreath ? 0 : Math.sin(Math.PI * beatFrac) * 14;

      els.measureHighlight.style.display = 'block';
      els.measureHighlight.style.left = r.x + 'px';
      els.measureHighlight.style.top = r.y + 'px';
      els.measureHighlight.style.width = r.w + 'px';
      els.measureHighlight.style.height = r.h + 'px';

      els.playheadLine.style.display = 'block';
      els.playheadLine.style.left = px + 'px';
      els.playheadLine.style.top = r.y + 'px';
      els.playheadLine.style.height = r.h + 'px';

      if (state.showBall) {
        els.orangeBall.style.display = 'block';
        els.orangeBall.style.left = px + 'px';
        els.orangeBall.style.top = Math.max(8, r.y - 4 - bounce) + 'px';
      } else {
        els.orangeBall.style.display = 'none';
      }

      if (allowScroll && r.sysIdx !== state.lastScrolledSys) {
        state.lastScrolledSys = r.sysIdx;
        const headerH = els.stickyTopWrap ? els.stickyTopWrap.getBoundingClientRect().height : 114;
        const wrapTop = els.scoreWrap.getBoundingClientRect().top + global.scrollY + r.y - headerH - 52;
        global.scrollTo({ top: Math.max(0, wrapTop), behavior: 'smooth' });
      }
    }

    // Header pills
    els.pillMeasure.textContent = `m.${String(info.mIdx + 1).padStart(2, '0')}/${state.score.meta.numMeasures}`;
    els.pillPass.textContent = vs.isCountIn
      ? `預備拍 ${vs.countInNum}/${state.countInBeats}`
      : (vs.isBreath ? '∨ 氣口呼吸' : (info.slot.label || '主奏'));
    els.pillBpm.textContent = formatBpmText(vs.bpm);

    // Beat pips
    const pips = els.beatDots.querySelectorAll('.beat-pip');
    const activeBeatIdx = vs.isCountIn ? (vs.countInNum - 1) % 4 : Math.floor(info.beatInM) % 4;
    pips.forEach((pip, idx) => {
      pip.classList.toggle('active', !vs.isCountIn && state.isPlaying && idx === activeBeatIdx);
      pip.classList.toggle('countin', vs.isCountIn && idx === activeBeatIdx);
    });

    // Scrubber & time
    if (document.activeElement !== els.slScrub) {
      els.slScrub.value = vs.beat.toFixed(2);
    }
    els.txtStep.textContent = `${info.slotIdx + 1}/${state.activeSeq.length}`;
    const sec = estimateTimeSecAtBeat(vs.beat);
    const mm = Math.floor(sec / 60);
    const ss = Math.floor(sec % 60);
    els.txtTime.textContent = `${mm}:${ss < 10 ? '0' : ''}${ss}`;

    // Active pitches readout
    const mNotes = state.score.notesByMeasure[info.mIdx] || [];
    const activePitches = [];
    mNotes.forEach(n => {
      if (info.beatInM >= n.sb - 0.01 && info.beatInM < n.sb + n.d) {
        activePitches.push(`${n.p}:${midiToName(n.k)}`);
      }
    });
    els.txtPitchLive.textContent = '即時音高：' + (activePitches.length ? activePitches.slice(0, 5).join(' ') : '--');

    // Rehearsal chip highlight
    let latestReh = 0;
    state.score.rehearsals.forEach(rh => { if (rh.m <= info.mIdx) latestReh = rh.m; });
    els.rehearsalBar.querySelectorAll('.reh-chip').forEach(ch => {
      ch.classList.toggle('active', parseInt(ch.dataset.m, 10) === latestReh);
    });
  }

  // =========================================================================
  // 7. Tap-to-Conduct Rubato Recorder (敲空白鍵錄製呼吸)
  // =========================================================================
  function startTapRubato() {
    if (!state.score) return;
    if (state.holdMode) exitHoldMode();
    stopPlayback(false);
    audio.init();
    state.tapMode = true;
    state.tapStartMeasure = state.loopEnabled ? (state.loopStart - 1) : state.selectedMeasure;
    state.tapBeatCursor = 0;
    state.tapTimestamps = [];
    state.tapRecordedBeats = [];

    els.tapStartM.textContent = String(state.tapStartMeasure + 1);
    els.tapStatus.innerHTML = `從第 <b>${state.tapStartMeasure + 1}</b> 小節開始：請依心中想要的樂句呼吸，每拍按一下空白鍵或右側按鈕（每敲一下即試音前進一拍）。`;
    els.tapBanner.classList.remove('hidden');
    els.btnTapRubato.classList.add('accent-active');
    els.btnTapRubato.setAttribute('aria-pressed', 'true');
  }

  function handleConductorTap() {
    if (!state.tapMode || !state.score) return;
    audio.init();
    const nowMs = performance.now();
    const n = state.score.meta.numMeasures;

    // Locate target measure & beat from tapStartMeasure + tapBeatCursor
    let rem = state.tapBeatCursor;
    let mIdx = state.tapStartMeasure;
    while (mIdx < n && rem >= (state.score.measureBeats[mIdx] || 4)) {
      rem -= (state.score.measureBeats[mIdx] || 4);
      mIdx++;
    }
    if (mIdx >= n) {
      applyTapRubato();
      return;
    }

    // Record inter-tap BPM
    let liveBpm = state.baseBpm;
    if (state.tapTimestamps.length > 0) {
      const dtSec = (nowMs - state.tapTimestamps[state.tapTimestamps.length - 1]) / 1000;
      if (dtSec > 0.18 && dtSec < 2.6) {
        liveBpm = 60.0 / dtSec;
        const effBase = state.baseBpm * (state.tempoPct / 100);
        const pct = Math.round(Math.max(25, Math.min(150, (liveBpm / effBase) * 100)));
        state.tapRecordedBeats.push({ mIdx, pct });
      }
    }
    state.tapTimestamps.push(nowMs);

    // Immediate auditory preview of notes starting on this beat!
    const mNotes = state.score.notesByMeasure[mIdx] || [];
    const nowAudio = audio.ctx.currentTime + 0.005;
    let sounded = false;
    mNotes.forEach(note => {
      if (note.sb >= rem - 0.05 && note.sb < rem + 0.95) {
        const dur = Math.min(0.65, Math.max(0.22, note.d * (60 / liveBpm)));
        audio.scheduleNote(note, nowAudio + (note.sb - rem) * (60 / liveBpm) * 0.5, dur, 1.0);
        sounded = true;
      }
    });
    if (!sounded) audio.scheduleClick(nowAudio, rem === 0, false);

    // Visual highlight on tapped measure/beat
    const r = state.measureRects.get(mIdx);
    if (r) {
      const mBeats = state.score.measureBeats[mIdx] || 4;
      const px = r.x + 8 + (rem / mBeats) * Math.max(10, r.w - 16);
      els.measureHighlight.style.display = 'block';
      els.measureHighlight.style.left = r.x + 'px';
      els.measureHighlight.style.top = r.y + 'px';
      els.measureHighlight.style.width = r.w + 'px';
      els.measureHighlight.style.height = r.h + 'px';
      els.orangeBall.style.display = 'block';
      els.orangeBall.style.left = px + 'px';
      els.orangeBall.style.top = Math.max(8, r.y - 12) + 'px';
    }

    els.tapStatus.innerHTML = `已錄製至 <b>m.${mIdx + 1} 第 ${Math.floor(rem) + 1} 拍</b> · 即時速度約 <b>${liveBpm.toFixed(1)} BPM</b>（已採樣 ${state.tapRecordedBeats.length} 拍，完成後按「✓ 套用曲線」）`;
    state.tapBeatCursor += 1;
  }

  function applyTapRubato() {
    if (!state.tapMode) return;
    if (state.tapRecordedBeats.length < 2) {
      showToast('敲擊拍數太少，請至少打 3 拍以上再套用');
      return;
    }
    // Average recorded % per measure
    const buckets = new Map();
    state.tapRecordedBeats.forEach(item => {
      if (!buckets.has(item.mIdx)) buckets.set(item.mIdx, []);
      buckets.get(item.mIdx).push(item.pct);
    });
    buckets.forEach((arr, mIdx) => {
      const avg = Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
      state.measureTempo[mIdx] = Math.max(25, Math.min(150, avg));
    });
    cancelTapRubato();
    state.showTempoLane = true;
    els.btnTempoLane.classList.add('active');
    renderTempoCurveOverlay();
    syncInspectorUI();
    savePracticeSettings();
    showToast(`已將錄製的呼吸曲線套用至 ${buckets.size} 個小節`);
  }

  function cancelTapRubato() {
    state.tapMode = false;
    els.tapBanner.classList.add('hidden');
    els.btnTapRubato.classList.remove('accent-active');
    els.btnTapRubato.setAttribute('aria-pressed', 'false');
  }

  // =========================================================================
  // 7B. Step-by-Step Sustained Intonation Hold Mode (逐音長音對準)
  // =========================================================================
  function getHoldTriggerPartIds() {
    if (!state.score) return new Set();
    if (state.viewMode !== 'full') {
      return new Set([state.viewMode]);
    }
    const anySolo = state.score.parts.some(p => audio.partSolo[p.id]);
    const audible = state.score.parts
      .filter(p => !audio.partMute[p.id] && (!anySolo || audio.partSolo[p.id]))
      .map(p => p.id);
    if (audible.length > 0) return new Set(audible);
    return new Set(state.score.parts.map(p => p.id));
  }

  function buildHoldEvents() {
    state.holdEvents = [];
    if (!state.score || !state.activeSeq.length) return;

    const triggerParts = getHoldTriggerPartIds();
    const EPS = 0.005;

    state.activeSeq.forEach((slot, slotIdx) => {
      const mIdx = slot.measureIdx;
      const mBeats = state.score.measureBeats[mIdx] || 4;
      const slotStartBeat = state.slotStarts[slotIdx] || 0;
      const allMNotes = state.score.notesByMeasure[mIdx] || [];
      const prevMNotes = mIdx > 0 ? (state.score.notesByMeasure[mIdx - 1] || []) : [];
      const prevMBeats = mIdx > 0 ? (state.score.measureBeats[mIdx - 1] || 4) : 4;

      const trigNotes = allMNotes.filter(n => triggerParts.has(n.p));
      if (!trigNotes.length) return;

      // Cluster unique onset beat positions within EPS
      const onsets = [];
      trigNotes.forEach(n => {
        if (!onsets.length || Math.abs(n.sb - onsets[onsets.length - 1]) > EPS) {
          onsets.push(n.sb);
        }
      });

      onsets.forEach((sb, idxInM) => {
        const onsetNotes = trigNotes.filter(n => Math.abs(n.sb - sb) <= EPS);

        // Collect all simultaneously sounding notes across all parts (including notes tied from previous bar)
        const sustainNotes = [];
        allMNotes.forEach(n => {
          if (n.sb <= sb + EPS && (n.sb + n.d) > sb + EPS) {
            const isTrigger = triggerParts.has(n.p) && Math.abs(n.sb - sb) <= EPS;
            sustainNotes.push({ ...n, _holdWeight: isTrigger ? 1.0 : 0.68 });
          }
        });
        prevMNotes.forEach(n => {
          if ((n.sb + n.d) > prevMBeats + sb + EPS) {
            sustainNotes.push({ ...n, _holdWeight: 0.65 });
          }
        });

        state.holdEvents.push({
          slotIdx,
          mIdx,
          sb,
          mBeats,
          seqBeat: slotStartBeat + sb,
          idxInM: idxInM + 1,
          totalInM: onsets.length,
          onsetNotes,
          sustainNotes: sustainNotes.length ? sustainNotes : onsetNotes
        });
      });
    });
  }

  function updateHoldBannerUI() {
    if (!state.holdMode || !state.holdEvents.length) return;
    const ev = state.holdEvents[state.holdCursor];
    if (!ev) return;

    const sortedMidis = Array.from(new Set(ev.onsetNotes.map(n => n.k))).sort((a, b) => b - a);
    const names = sortedMidis.map(midiToName);
    els.holdPitchBig.textContent = names.join(' + ');
    els.holdPitchBig.classList.toggle('muted', state.holdMuted);

    if (sortedMidis.length === 1) {
      const hz = 440.0 * Math.pow(2, (sortedMidis[0] - 69) / 12);
      els.holdFreqSub.textContent = hz.toFixed(1) + ' Hz';
    } else {
      els.holdFreqSub.textContent = `${sortedMidis.length} 音雙音／和弦`;
    }

    els.holdPosMeta.textContent = `m.${ev.mIdx + 1} · 本節第 ${ev.idxInM}/${ev.totalInM} 音（總計 ${state.holdCursor + 1}/${state.holdEvents.length}）`;
    els.btnHoldMute.textContent = state.holdMuted ? '🔊 發聲 (R)' : '🔇 靜音 (R)';
    els.btnHoldMute.classList.toggle('accent-active', state.holdMuted);

    const multiPart = state.score && state.score.parts.length > 1;
    els.btnHoldHarmony.classList.toggle('hidden', !multiPart);
    els.btnHoldHarmony.textContent = state.holdIncludeHarmony ? '和聲：含持續伴奏' : '和聲：僅此音';
    els.btnHoldHarmony.classList.toggle('active', state.holdIncludeHarmony);
  }

  function activateHoldStep(idx, allowScroll) {
    if (!state.holdMode || !state.holdEvents.length) return;
    const clamped = Math.max(0, Math.min(state.holdEvents.length - 1, idx));
    state.holdCursor = clamped;
    const ev = state.holdEvents[clamped];

    state.currentBeat = ev.seqBeat;
    selectMeasure(ev.mIdx);

    const notesToPlay = state.holdIncludeHarmony ? ev.sustainNotes : ev.onsetNotes;
    if (state.holdMuted) {
      audio.stopSustainedNotes();
    } else {
      audio.startSustainedNotes(notesToPlay);
      notesToPlay.forEach(n => flashPartDot(n.p, 0));
    }

    // Position highlight, playhead line, and orange ball precisely on this note's beat!
    const tempoEv = evaluateTempoAtBeat(ev.seqBeat);
    renderPlayheadVisuals({
      beat: ev.seqBeat,
      bpm: tempoEv.bpm,
      isCountIn: false,
      countInNum: 0,
      isBreath: true // keeps orange ball calmly resting right on top of the held note
    }, allowScroll);

    els.pillPass.textContent = state.holdMuted ? '🎯 長音靜音' : '🎯 長音延續中';
    updateHoldBannerUI();
  }

  function startHoldMode(preferredMIdx) {
    if (!state.score) return;
    if (state.tapMode) cancelTapRubato();
    stopPlayback(false);
    audio.init();

    buildHoldEvents();
    if (!state.holdEvents.length) {
      showToast('目前範圍內沒有可發聲的音符');
      return;
    }

    state.holdMode = true;
    state.holdMuted = false;
    els.holdBanner.classList.remove('hidden');
    els.btnNoteHold.classList.add('active');
    els.btnNoteHold.setAttribute('aria-pressed', 'true');
    syncStickyOffset();

    const targetM = typeof preferredMIdx === 'number' ? preferredMIdx : state.selectedMeasure;
    let startIdx = state.holdEvents.findIndex(e => e.mIdx >= targetM);
    if (startIdx < 0) startIdx = 0;

    activateHoldStep(startIdx, true);
    showToast('已開啟逐音長音對準：按空白鍵或 → 推進下一個音');
  }

  function exitHoldMode() {
    if (!state.holdMode) return;
    state.holdMode = false;
    state.holdMuted = false;
    audio.stopSustainedNotes();
    els.holdBanner.classList.add('hidden');
    els.btnNoteHold.classList.remove('active');
    els.btnNoteHold.setAttribute('aria-pressed', 'false');
    syncStickyOffset();
    if (state.score) {
      const ev = evaluateTempoAtBeat(state.currentBeat);
      renderPlayheadVisuals({ beat: state.currentBeat, bpm: ev.bpm, isCountIn: false, countInNum: 0, isBreath: false }, false);
    }
  }

  function stepHold(delta) {
    if (!state.holdMode || !state.holdEvents.length) return;
    let next = state.holdCursor + delta;
    if (next >= state.holdEvents.length) {
      if (state.loopEnabled) {
        next = 0;
        showToast(`已回到循環起點 m.${state.loopStart}`);
      } else {
        showToast('已到達本曲最後一個音');
        return;
      }
    } else if (next < 0) {
      if (state.loopEnabled) {
        next = state.holdEvents.length - 1;
      } else {
        showToast('已在第一個音');
        return;
      }
    }
    state.holdMuted = false;
    activateHoldStep(next, state.autoScroll);
  }

  function toggleHoldMute() {
    if (!state.holdMode) return;
    state.holdMuted = !state.holdMuted;
    activateHoldStep(state.holdCursor, false);
  }

  function jumpHoldToMeasure(mIdx) {
    if (!state.holdMode || !state.score) return;
    let idx = state.holdEvents.findIndex(e => e.mIdx === mIdx);
    if (idx < 0 && state.loopEnabled) {
      // Clicked outside A-B loop while in Hold Mode: disable loop & rebuild events
      state.loopEnabled = false;
      syncControlsFromState();
      rebuildActiveSequence();
      renderHitboxes();
      buildHoldEvents();
      idx = state.holdEvents.findIndex(e => e.mIdx === mIdx);
    }
    if (idx < 0) idx = state.holdEvents.findIndex(e => e.mIdx >= mIdx);
    if (idx < 0) idx = 0;
    state.holdMuted = false;
    activateHoldStep(idx, false);
  }

  function refreshHoldIfActive() {
    if (!state.holdMode) return;
    const prevM = state.holdEvents[state.holdCursor] ? state.holdEvents[state.holdCursor].mIdx : state.selectedMeasure;
    buildHoldEvents();
    if (!state.holdEvents.length) {
      exitHoldMode();
      return;
    }
    let idx = state.holdEvents.findIndex(e => e.mIdx >= prevM);
    if (idx < 0) idx = 0;
    activateHoldStep(idx, false);
  }

  // =========================================================================
  // 8. UI Builders & Inspector Sync
  // =========================================================================
  function updateSelectedClasses() {
    const sel = String(state.selectedMeasure);
    els.hitboxLayer.querySelectorAll('.measure-hitbox').forEach(el => {
      el.classList.toggle('selected-m', el.dataset.mIdx === sel);
    });
    els.tempoTrackLayer.querySelectorAll('.tempo-node').forEach(el => {
      el.classList.toggle('selected', el.dataset.mIdx === sel);
    });
  }

  function selectMeasure(mIdx) {
    if (!state.score) return;
    state.selectedMeasure = Math.max(0, Math.min(state.score.meta.numMeasures - 1, mIdx));
    syncInspectorUI();
    updateSelectedClasses();
  }

  function syncInspectorUI() {
    const m = state.selectedMeasure;
    const t = state.measureTempo[m] !== undefined ? state.measureTempo[m] : 100;
    const b = state.measureBreath[m] !== undefined ? state.measureBreath[m] : 0;
    const v = state.measureVol[m] !== undefined ? state.measureVol[m] : 100;

    els.inspMBadge.textContent = 'm. ' + (m + 1);
    els.slInspTempo.value = String(t);
    els.valInspTempo.textContent = t + '%';
    els.slInspBreath.value = String(Math.round(b * 100));
    els.valInspBreath.textContent = b.toFixed(2) + ' 秒';
    els.slInspVol.value = String(v);
    els.valInspVol.textContent = v + '%';
  }

  function buildMixerUI() {
    els.mixerContainer.innerHTML = '';
    state.score.parts.forEach(p => {
      const volPct = Math.round((audio.partVol[p.id] !== undefined ? audio.partVol[p.id] : 1) * 100);
      const row = document.createElement('div');
      row.className = 'mixer-row';
      row.innerHTML = `
        <span id="dot-${p.id}" class="part-dot" style="background:${p.color};"></span>
        <div class="mixer-main">
          <div class="mixer-top">
            <span class="part-label" title="${p.zh} (${p.en})">${p.zh}</span>
            <span id="vol-lbl-${p.id}" class="vol-txt mono">${volPct}%</span>
          </div>
          <input id="vol-sl-${p.id}" type="range" min="0" max="150" step="1" value="${volPct}" class="slider" />
        </div>
        <div class="mixer-btns">
          <button id="mute-${p.id}" class="ms-btn ${audio.partMute[p.id] ? 'mute-on' : ''}" type="button" title="靜音">M</button>
          <button id="solo-${p.id}" class="ms-btn ${audio.partSolo[p.id] ? 'solo-on' : ''}" type="button" title="獨奏">S</button>
        </div>
      `;
      els.mixerContainer.appendChild(row);

      const sl = $('vol-sl-' + p.id);
      const lbl = $('vol-lbl-' + p.id);
      const bm = $('mute-' + p.id);
      const bs = $('solo-' + p.id);

      sl.addEventListener('input', () => {
        const val = parseInt(sl.value, 10);
        audio.partVol[p.id] = val / 100;
        lbl.textContent = val + '%';
        audio.updateMix();
        savePracticeSettings();
      });
      bm.addEventListener('click', () => {
        audio.partMute[p.id] = !audio.partMute[p.id];
        syncMixerButtonsUI();
        audio.updateMix();
        savePracticeSettings();
      });
      bs.addEventListener('click', () => {
        audio.partSolo[p.id] = !audio.partSolo[p.id];
        syncMixerButtonsUI();
        audio.updateMix();
        savePracticeSettings();
      });
    });
    buildMiniMixerUI();
  }

  function buildMiniMixerUI() {
    els.standMiniMixer.innerHTML = '';
    if (!state.score || state.score.parts.length <= 1) {
      els.standMiniMixer.classList.add('hidden');
      return;
    }
    state.score.parts.forEach(p => {
      const chip = document.createElement('div');
      chip.className = 'mini-mix-chip';
      chip.innerHTML = `
        <span id="mini-dot-${p.id}" class="part-dot" style="background:${p.color};"></span>
        <span class="mini-mix-name" title="${p.zh}">${p.zh}</span>
        <button id="mini-mute-${p.id}" class="ms-btn ${audio.partMute[p.id] ? 'mute-on' : ''}" type="button" title="靜音 ${p.zh}">M</button>
        <button id="mini-solo-${p.id}" class="ms-btn ${audio.partSolo[p.id] ? 'solo-on' : ''}" type="button" title="獨奏 ${p.zh}">S</button>
      `;
      els.standMiniMixer.appendChild(chip);
      $('mini-mute-' + p.id).addEventListener('click', () => {
        audio.partMute[p.id] = !audio.partMute[p.id];
        syncMixerButtonsUI();
        audio.updateMix();
        savePracticeSettings();
      });
      $('mini-solo-' + p.id).addEventListener('click', () => {
        audio.partSolo[p.id] = !audio.partSolo[p.id];
        syncMixerButtonsUI();
        audio.updateMix();
        savePracticeSettings();
      });
    });
    updateLayoutUI();
  }

  function syncMixerButtonsUI() {
    if (!state.score) return;
    state.score.parts.forEach(p => {
      const bm = $('mute-' + p.id);
      const bs = $('solo-' + p.id);
      const mbm = $('mini-mute-' + p.id);
      const mbs = $('mini-solo-' + p.id);
      if (bm) bm.classList.toggle('mute-on', !!audio.partMute[p.id]);
      if (bs) bs.classList.toggle('solo-on', !!audio.partSolo[p.id]);
      if (mbm) mbm.classList.toggle('mute-on', !!audio.partMute[p.id]);
      if (mbs) mbs.classList.toggle('solo-on', !!audio.partSolo[p.id]);
    });
  }

  function updateLayoutUI() {
    const phone = isPhoneViewport();
    document.body.classList.toggle('stand-mode', state.standMode);
    document.body.classList.toggle('sidebar-collapsed', !state.standMode && state.sidebarCollapsed && !phone);

    els.btnStandMode.classList.toggle('active', state.standMode);
    els.btnStandMode.setAttribute('aria-pressed', String(state.standMode));
    els.standBtnTxt.textContent = state.standMode ? '離開譜架' : '譜架模式';

    if (phone) {
      els.sidebarToggleIco.textContent = '🎛️';
      els.sidebarToggleTxt.textContent = '混音調速';
    } else {
      els.sidebarToggleIco.textContent = state.sidebarCollapsed ? '▶' : '◀';
      els.sidebarToggleTxt.textContent = state.sidebarCollapsed ? '展開側欄' : '收合側欄';
    }
    els.btnToggleSidebar.classList.toggle('hidden', state.standMode);

    // Show top inline M/S mini-mixer whenever in Stand Mode, sidebar collapsed, or Phone
    const hasMulti = !!(state.score && state.score.parts.length > 1);
    const showMini = hasMulti && (state.standMode || state.sidebarCollapsed || phone);
    els.standMiniMixer.classList.toggle('hidden', !showMini);
    syncStickyOffset();
  }

  function buildViewTabs() {
    els.viewTabs.innerHTML = '';
    const list = [{ id: 'full', label: state.score.parts.length > 1 ? `全部總譜 (${state.score.parts.length}部)` : '完整樂譜' }]
      .concat(state.score.parts.length > 1 ? state.score.parts.map(p => ({ id: p.id, label: p.zh })) : []);

    list.forEach(item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn xs' + (state.viewMode === item.id ? ' active' : '');
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        if (state.viewMode === item.id) return;
        state.viewMode = item.id;
        state.lastScrolledSys = -1;
        buildViewTabs();
        renderScore();
        refreshHoldIfActive();
      });
      els.viewTabs.appendChild(btn);
    });
  }

  function buildRehearsalBar() {
    els.rehearsalBar.innerHTML = '';
    state.score.rehearsals.forEach(rh => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'reh-chip';
      chip.dataset.m = String(rh.m);
      chip.textContent = rh.label;
      chip.addEventListener('click', () => seekToMeasureIdx(rh.m, false));
      els.rehearsalBar.appendChild(chip);
    });
  }

  function syncControlsFromState() {
    if (!state.score) return;
    els.slBaseBpm.value = String(state.baseBpm);
    els.valBaseBpm.textContent = formatBpmText(state.baseBpm * state.tempoPct / 100);

    els.tempoPresets.querySelectorAll('.seg-btn').forEach(b => {
      b.classList.toggle('active', parseInt(b.dataset.pct, 10) === state.tempoPct);
    });

    els.inpLoopStart.max = String(state.score.meta.numMeasures);
    els.inpLoopEnd.max = String(state.score.meta.numMeasures);
    els.inpBatchStart.max = String(state.score.meta.numMeasures);
    els.inpBatchEnd.max = String(state.score.meta.numMeasures);
    if (parseInt(els.inpBatchEnd.value, 10) > state.score.meta.numMeasures) {
      els.inpBatchEnd.value = String(state.score.meta.numMeasures);
    }
    els.inpLoopStart.value = String(state.loopStart);
    els.inpLoopEnd.value = String(state.loopEnd);
    els.selCountIn.value = String(state.countInBeats);

    els.btnLoopToggle.textContent = state.loopEnabled ? '🔁 A–B 循環：開' : '🔁 A–B 循環：關';
    els.btnLoopToggle.classList.toggle('accent-active', state.loopEnabled);
    els.btnLoopToggle.setAttribute('aria-pressed', String(state.loopEnabled));

    els.btnRampToggle.textContent = state.rampEnabled ? '📈 漸進加速：開' : '📈 漸進加速：關';
    els.btnRampToggle.classList.toggle('accent-active', state.rampEnabled);
    els.btnRampToggle.setAttribute('aria-pressed', String(state.rampEnabled));
    els.rampConfig.classList.toggle('hidden', !state.rampEnabled);
    els.inpRampStart.value = String(state.rampStartPct);
    els.inpRampTarget.value = String(state.rampTargetPct);
    els.inpRampEvery.value = String(state.rampEvery);
    els.inpRampStep.value = String(state.rampStep);
    updateRampBadgeUI();

    els.btnRepeats.textContent = state.repeatsOn ? '↻ 反覆：開' : '↻ 反覆：關';
    els.btnRepeats.classList.toggle('active', state.repeatsOn);
    els.btnRepeats.setAttribute('aria-pressed', String(state.repeatsOn));

    // Sync drone tonic label
    const dName = NOTE_NAMES[audio.dronePitchClass] + audio.droneOctave;
    els.droneQuickNote.textContent = dName;
    els.selDronePitch.value = String(audio.dronePitchClass);
    els.selDroneOct.value = String(audio.droneOctave);
    els.btnDroneQuick.classList.toggle('accent-active', audio.droneActive);
    els.btnDroneDrawer.textContent = audio.droneActive ? `持續低音：開（${dName}）` : '持續低音：關';
    els.btnDroneDrawer.classList.toggle('accent-active', audio.droneActive);

    syncInspectorUI();
  }

  // =========================================================================
  // 9. Loading Scores (File Upload, Drag & Drop, Demos, IndexedDB Library)
  // =========================================================================
  async function loadScoreFromXml(xmlText, fileName, saveToLib) {
    try {
      if (state.holdMode) exitHoldMode();
      stopPlayback(true);
      const parsed = NS.XmlParser.parseMusicXml(xmlText, fileName);
      state.score = parsed;
      state.viewMode = 'full';
      state.selectedMeasure = 0;
      audio.setScore(parsed);
      loadPracticeSettings(parsed);

      // Default drone to the piece's tonic pitch class (octave 3)
      audio.dronePitchClass = parsed.meta.tonicPc;
      if (audio.droneActive) audio.setDrone(true, audio.dronePitchClass, audio.droneOctave, audio.droneVol);

      els.pieceTitle.textContent = parsed.meta.title;
      els.pieceMeta.textContent = `${parsed.meta.composer ? parsed.meta.composer + ' · ' : ''}${parsed.meta.keyName} 大調 · ${parsed.meta.beatsPerMeasure}/${parsed.meta.beatType} · ${parsed.parts.length} 聲部 · ${parsed.meta.numMeasures} 小節`;
      els.txtNoteTotal.textContent = `總音符：${parsed.meta.totalNotes}`;

      rebuildActiveSequence();
      syncControlsFromState();
      buildMixerUI();
      buildViewTabs();
      buildRehearsalBar();
      renderScore();

      if (saveToLib) {
        let savedToDb = false;
        try {
          savedToDb = await LocalLibrary.save({
            id: parsed.meta.id,
            title: parsed.meta.title,
            fileName: fileName || (parsed.meta.title + '.musicxml'),
            partsCount: parsed.parts.length,
            numMeasures: parsed.meta.numMeasures,
            keyName: parsed.meta.keyName,
            xmlText,
            savedAt: Date.now()
          });
          await refreshLibraryUI();
        } catch (_) {}
        showToast(savedToDb
          ? `已載入並存入本機曲庫：${parsed.meta.title}`
          : `已載入樂譜：${parsed.meta.title}（目前為暫存模式）`);
      }
    } catch (err) {
      console.error('loadScoreFromXml error:', err);
      showToast('載入失敗：' + (err && err.message ? err.message : '無法解析檔案'));
    }
  }

  async function handleFileObject(file) {
    if (!file) return;
    const name = file.name || 'score.musicxml';
    try {
      if (/\.mxl$/i.test(name)) {
        const buf = await file.arrayBuffer();
        const xmlText = await NS.XmlParser.extractXmlFromMxl(buf);
        await loadScoreFromXml(xmlText, name, true);
      } else if (/\.(musicxml|xml)$/i.test(name)) {
        const xmlText = await file.text();
        await loadScoreFromXml(xmlText, name, true);
      } else if (/\.mscz$/i.test(name)) {
        showToast('此為 MuseScore 專案檔（.mscz），請先在 MuseScore 匯出為「未壓縮 .musicxml」再拖入');
      } else {
        showToast('不支援的格式：' + name + '（請上傳 .musicxml 或 .mxl）');
      }
    } catch (err) {
      showToast('檔案讀取失敗：' + (err && err.message ? err.message : '格式異常'));
    }
  }

  async function refreshLibraryUI() {
    const items = await LocalLibrary.list();
    els.libraryCount.textContent = String(items.length);
    els.libraryList.innerHTML = '';

    if (items.length === 0) {
      els.libraryList.innerHTML = '<div class="muted-sm">尚未儲存任何本機樂譜。直接把 .musicxml 或 .mxl 拖入頁面即可自動收錄。</div>';
      return;
    }

    items.forEach(item => {
      const div = document.createElement('div');
      div.className = 'lib-item' + (state.score && state.score.meta.id === item.id ? ' current' : '');
      const dateStr = new Date(item.savedAt || Date.now()).toLocaleDateString('zh-TW');
      div.innerHTML = `
        <div class="lib-info">
          <div class="lib-name" title="${item.title}">${item.title}</div>
          <div class="lib-meta">${item.partsCount} 聲部 · ${item.numMeasures} 小節 · ${item.keyName}調 · ${dateStr}</div>
        </div>
        <div class="lib-actions">
          <button type="button" class="btn xs primary lib-load">載入</button>
          <button type="button" class="btn xs danger lib-del">刪</button>
        </div>
      `;
      div.querySelector('.lib-load').addEventListener('click', async () => {
        const full = await LocalLibrary.get(item.id);
        if (full && full.xmlText) {
          await loadScoreFromXml(full.xmlText, full.fileName, false);
          closeDrawers();
          showToast('已切換樂譜：' + full.title);
        }
      });
      div.querySelector('.lib-del').addEventListener('click', async () => {
        await LocalLibrary.remove(item.id);
        refreshLibraryUI();
        showToast('已從本機曲庫移除');
      });
      els.libraryList.appendChild(div);
    });
  }

  // =========================================================================
  // 10. Drawers & Event Binding
  // =========================================================================
  function openDrawer(drawerEl) {
    document.body.classList.remove('mobile-sidebar-open');
    els.drawerLibrary.classList.add('hidden');
    els.drawerTone.classList.add('hidden');
    els.drawerBackdrop.classList.remove('hidden');
    drawerEl.classList.remove('hidden');
  }
  function openMobileSidebar() {
    els.drawerLibrary.classList.add('hidden');
    els.drawerTone.classList.add('hidden');
    els.drawerBackdrop.classList.remove('hidden');
    document.body.classList.add('mobile-sidebar-open');
  }
  function closeDrawers() {
    document.body.classList.remove('mobile-sidebar-open');
    els.drawerBackdrop.classList.add('hidden');
    els.drawerLibrary.classList.add('hidden');
    els.drawerTone.classList.add('hidden');
  }

  function bindEvents() {
    els.btnPlay.addEventListener('click', startPlayback);
    els.btnStop.addEventListener('click', () => { if (state.holdMode) exitHoldMode(); stopPlayback(true); });
    els.btnTestSound.addEventListener('click', () => {
      audio.playTestArpeggio();
      showToast('正在播放柔和弦樂測試音（D 大調）');
    });

    // File input & drag-and-drop (both drop-zone and entire document body)
    els.fileInput.addEventListener('change', e => {
      if (e.target.files && e.target.files[0]) handleFileObject(e.target.files[0]);
      e.target.value = '';
    });

    let dragDepth = 0;
    document.addEventListener('dragenter', e => {
      e.preventDefault();
      dragDepth++;
      if (els.dragOverlay) els.dragOverlay.classList.remove('hidden');
    });
    document.addEventListener('dragover', e => { e.preventDefault(); });
    document.addEventListener('dragleave', e => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 && els.dragOverlay) els.dragOverlay.classList.add('hidden');
    });
    document.addEventListener('drop', e => {
      e.preventDefault();
      dragDepth = 0;
      if (els.dragOverlay) els.dragOverlay.classList.add('hidden');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleFileObject(e.dataTransfer.files[0]);
      }
    });

    els.btnDemoAdagio.addEventListener('click', () => {
      loadScoreFromXml(NS.XmlParser.makeDemoXml('adagio'), 'Demo_Adagio.musicxml', false);
      closeDrawers();
      showToast('已載入示範曲：抒情柔板四重奏');
    });
    els.btnDemoRepeat.addEventListener('click', () => {
      loadScoreFromXml(NS.XmlParser.makeDemoXml('repeat'), 'Demo_Repeat.musicxml', false);
      closeDrawers();
      showToast('已載入示範曲：巴洛克卡農（含反覆記號）');
    });

    // Drawers, Stand Mode, Sidebar Collapse & Mobile Tools
    els.btnOpenLibrary.addEventListener('click', () => { refreshLibraryUI(); openDrawer(els.drawerLibrary); });
    els.btnCloseLibrary.addEventListener('click', closeDrawers);
    els.btnOpenTone.addEventListener('click', () => openDrawer(els.drawerTone));
    els.btnCloseTone.addEventListener('click', closeDrawers);
    els.drawerBackdrop.addEventListener('click', closeDrawers);
    els.btnCloseSidebarMobile.addEventListener('click', closeDrawers);

    els.btnStandMode.addEventListener('click', () => {
      state.standMode = !state.standMode;
      document.body.classList.remove('mobile-tools-open');
      closeDrawers();
      updateLayoutUI();
      setTimeout(() => { syncStickyOffset(); renderScore(); }, 70);
    });

    els.btnToggleSidebar.addEventListener('click', () => {
      if (isPhoneViewport()) {
        if (document.body.classList.contains('mobile-sidebar-open')) closeDrawers();
        else openMobileSidebar();
      } else {
        state.sidebarCollapsed = !state.sidebarCollapsed;
        updateLayoutUI();
        setTimeout(() => { syncStickyOffset(); renderScore(); }, 70);
      }
    });

    els.btnMobileTools.addEventListener('click', () => {
      const open = document.body.classList.toggle('mobile-tools-open');
      els.btnMobileTools.classList.toggle('active', open);
      els.btnMobileTools.setAttribute('aria-expanded', String(open));
      syncStickyOffset();
    });

    // Dynamic Zoom-Reflow (Zoom In -> fewer bars/line; Zoom Out -> more bars/line)
    els.btnZoomIn.addEventListener('click', () => {
      if (!state.score) return;
      const idx = ZOOM_STEPS.indexOf(state.barsPerLine);
      const curIdx = idx >= 0 ? idx : ZOOM_STEPS.findIndex(v => v >= state.barsPerLine);
      const nextIdx = Math.max(0, (curIdx >= 0 ? curIdx : 3) - 1);
      state.barsPerLineMode = 'manual';
      state.barsPerLine = ZOOM_STEPS[nextIdx];
      renderScore();
      showToast(`已放大譜面：每行 ${state.barsPerLine} 小節`);
    });
    els.btnZoomOut.addEventListener('click', () => {
      if (!state.score) return;
      const idx = ZOOM_STEPS.indexOf(state.barsPerLine);
      const curIdx = idx >= 0 ? idx : ZOOM_STEPS.findIndex(v => v >= state.barsPerLine);
      const nextIdx = Math.min(ZOOM_STEPS.length - 1, (curIdx >= 0 ? curIdx : 3) + 1);
      state.barsPerLineMode = 'manual';
      state.barsPerLine = ZOOM_STEPS[nextIdx];
      renderScore();
      showToast(`已縮小譜面：每行 ${state.barsPerLine} 小節`);
    });
    els.btnZoomAuto.addEventListener('click', () => {
      if (!state.score) return;
      state.barsPerLineMode = 'auto';
      renderScore();
      showToast(`已恢復自動排版：每行 ${state.barsPerLine} 小節`);
    });

    // Tempo & Presets
    els.slBaseBpm.addEventListener('input', () => {
      state.baseBpm = parseInt(els.slBaseBpm.value, 10);
      els.valBaseBpm.textContent = formatBpmText(state.baseBpm * state.tempoPct / 100);
      savePracticeSettings();
    });
    els.tempoPresets.querySelectorAll('.seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.tempoPct = parseInt(btn.dataset.pct, 10);
        syncControlsFromState();
        savePracticeSettings();
      });
    });

    // A-B Loop, Count-in & Speed Ramp
    function sanitizeLoop() {
      const n = state.score ? state.score.meta.numMeasures : 1;
      let s = Math.max(1, Math.min(n, parseInt(els.inpLoopStart.value, 10) || 1));
      let e = Math.max(1, Math.min(n, parseInt(els.inpLoopEnd.value, 10) || n));
      if (s > e) { const t = s; s = e; e = t; }
      state.loopStart = s;
      state.loopEnd = e;
      els.inpLoopStart.value = String(s);
      els.inpLoopEnd.value = String(e);
    }

    els.btnLoopToggle.addEventListener('click', () => {
      if (!state.score) return;
      sanitizeLoop();
      state.loopEnabled = !state.loopEnabled;
      const wasPlaying = state.isPlaying;
      stopPlayback(true);
      rebuildActiveSequence();
      syncControlsFromState();
      renderHitboxes();
      savePracticeSettings();
      refreshHoldIfActive();
      if (wasPlaying) startPlayback();
    });

    [els.inpLoopStart, els.inpLoopEnd].forEach(inp => {
      inp.addEventListener('change', () => {
        sanitizeLoop();
        if (state.loopEnabled) {
          stopPlayback(true);
          rebuildActiveSequence();
        }
        renderHitboxes();
        savePracticeSettings();
      });
    });

    els.selCountIn.addEventListener('change', () => {
      state.countInBeats = parseInt(els.selCountIn.value, 10) || 0;
      savePracticeSettings();
    });

    els.btnRampToggle.addEventListener('click', () => {
      if (!state.score) return;
      state.rampEnabled = !state.rampEnabled;
      if (state.rampEnabled && !state.loopEnabled) {
        state.loopEnabled = true;
        rebuildActiveSequence();
        renderHitboxes();
      }
      state.rampLoopCounter = 0;
      state.rampCurrentPct = state.rampStartPct;
      syncControlsFromState();
      syncStickyOffset();
      savePracticeSettings();
      if (state.rampEnabled) showToast(`已啟用漸進加速：${state.rampStartPct}% → ${state.rampTargetPct}%`);
    });

    [els.inpRampStart, els.inpRampTarget, els.inpRampEvery, els.inpRampStep].forEach(inp => {
      inp.addEventListener('change', () => {
        state.rampStartPct = Math.max(20, Math.min(120, parseInt(els.inpRampStart.value, 10) || 50));
        state.rampTargetPct = Math.max(state.rampStartPct, Math.min(140, parseInt(els.inpRampTarget.value, 10) || 100));
        state.rampEvery = Math.max(1, Math.min(8, parseInt(els.inpRampEvery.value, 10) || 2));
        state.rampStep = Math.max(1, Math.min(15, parseInt(els.inpRampStep.value, 10) || 5));
        state.rampCurrentPct = state.rampStartPct;
        state.rampLoopCounter = 0;
        syncControlsFromState();
        savePracticeSettings();
      });
    });

    // Toggles: Tempo Lane, Tap Rubato, Drone, Metronome, Ball, Repeats
    els.btnTempoLane.addEventListener('click', () => {
      state.showTempoLane = !state.showTempoLane;
      els.btnTempoLane.classList.toggle('active', state.showTempoLane);
      els.btnTempoLane.setAttribute('aria-pressed', String(state.showTempoLane));
      renderTempoCurveOverlay();
    });

    els.btnTapRubato.addEventListener('click', () => {
      if (state.tapMode) cancelTapRubato();
      else startTapRubato();
    });
    els.btnTapPad.addEventListener('click', handleConductorTap);
    els.btnTapApply.addEventListener('click', applyTapRubato);
    els.btnTapCancel.addEventListener('click', cancelTapRubato);

    // Step-by-Step Sustained Intonation Hold Controls
    els.btnNoteHold.addEventListener('click', () => {
      els.btnNoteHold.blur();
      if (state.holdMode) exitHoldMode();
      else startHoldMode();
    });
    els.btnHoldNext.addEventListener('click', () => { els.btnHoldNext.blur(); stepHold(1); });
    els.btnHoldPrev.addEventListener('click', () => { els.btnHoldPrev.blur(); stepHold(-1); });
    els.btnHoldMute.addEventListener('click', () => { els.btnHoldMute.blur(); toggleHoldMute(); });
    els.btnHoldHarmony.addEventListener('click', () => {
      els.btnHoldHarmony.blur();
      state.holdIncludeHarmony = !state.holdIncludeHarmony;
      activateHoldStep(state.holdCursor, false);
    });
    els.btnHoldExit.addEventListener('click', exitHoldMode);

    function toggleDrone() {
      const next = !audio.droneActive;
      audio.setDrone(next, audio.dronePitchClass, audio.droneOctave, audio.droneVol);
      syncControlsFromState();
      showToast(next ? `已開啟背景持續定音：${NOTE_NAMES[audio.dronePitchClass]}${audio.droneOctave}` : '已關閉背景持續定音');
    }
    els.btnDroneQuick.addEventListener('click', toggleDrone);
    els.btnDroneDrawer.addEventListener('click', toggleDrone);

    els.selDronePitch.addEventListener('change', () => {
      audio.dronePitchClass = parseInt(els.selDronePitch.value, 10);
      if (audio.droneActive) audio.setDrone(true, audio.dronePitchClass, audio.droneOctave, audio.droneVol);
      syncControlsFromState();
    });
    els.selDroneOct.addEventListener('change', () => {
      audio.droneOctave = parseInt(els.selDroneOct.value, 10);
      if (audio.droneActive) audio.setDrone(true, audio.dronePitchClass, audio.droneOctave, audio.droneVol);
      syncControlsFromState();
    });
    els.slDroneVol.addEventListener('input', () => {
      const v = parseInt(els.slDroneVol.value, 10);
      audio.droneVol = v / 100;
      els.valDroneVol.textContent = v + '%';
      audio.updateMix();
    });

    els.btnMetro.addEventListener('click', () => {
      state.metronomeOn = !state.metronomeOn;
      els.btnMetro.classList.toggle('accent-active', state.metronomeOn);
      els.btnMetro.setAttribute('aria-pressed', String(state.metronomeOn));
    });

    els.btnBall.addEventListener('click', () => {
      state.showBall = !state.showBall;
      els.btnBall.classList.toggle('active', state.showBall);
      els.btnBall.setAttribute('aria-pressed', String(state.showBall));
      if (!state.showBall) els.orangeBall.style.display = 'none';
    });

    els.btnRepeats.addEventListener('click', () => {
      if (!state.score) return;
      state.repeatsOn = !state.repeatsOn;
      stopPlayback(true);
      rebuildActiveSequence();
      syncControlsFromState();
    });

    // Mixer Reset
    els.btnResetMixer.addEventListener('click', () => {
      if (!state.score) return;
      state.score.parts.forEach(p => {
        audio.partVol[p.id] = 1.0;
        audio.partMute[p.id] = false;
        audio.partSolo[p.id] = false;
      });
      audio.updateMix();
      buildMixerUI();
      savePracticeSettings();
    });

    // Inspector Mode Tabs (Single vs Batch)
    function setInspMode(mode) {
      const isBatch = mode === 'batch';
      els.tabInspSingle.classList.toggle('active', !isBatch);
      els.tabInspSingle.setAttribute('aria-selected', String(!isBatch));
      els.tabInspBatch.classList.toggle('active', isBatch);
      els.tabInspBatch.setAttribute('aria-selected', String(isBatch));
      els.inspPanelSingle.classList.toggle('hidden', isBatch);
      els.inspPanelBatch.classList.toggle('hidden', !isBatch);
    }
    els.tabInspSingle.addEventListener('click', () => setInspMode('single'));
    els.tabInspBatch.addEventListener('click', () => {
      if (state.score) {
        const n = state.score.meta.numMeasures;
        const curM = state.selectedMeasure + 1;
        els.inpBatchStart.value = String(curM);
        els.inpBatchEnd.value = String(Math.min(n, Math.max(curM + 3, parseInt(els.inpBatchEnd.value, 10) || curM + 3)));
      }
      setInspMode('batch');
    });

    function sanitizeBatchRange() {
      const n = state.score ? state.score.meta.numMeasures : 1;
      let s = Math.max(1, Math.min(n, parseInt(els.inpBatchStart.value, 10) || 1));
      let e = Math.max(1, Math.min(n, parseInt(els.inpBatchEnd.value, 10) || n));
      if (s > e) { const t = s; s = e; e = t; }
      els.inpBatchStart.value = String(s);
      els.inpBatchEnd.value = String(e);
      return [s, e];
    }

    els.btnBatchUseLoop.addEventListener('click', () => {
      if (!state.score) return;
      els.inpBatchStart.value = String(state.loopStart);
      els.inpBatchEnd.value = String(state.loopEnd);
    });
    els.btnBatchFromCur.addEventListener('click', () => {
      if (!state.score) return;
      els.inpBatchStart.value = String(state.selectedMeasure + 1);
      els.inpBatchEnd.value = String(state.score.meta.numMeasures);
    });
    els.btnBatchAll.addEventListener('click', () => {
      if (!state.score) return;
      els.inpBatchStart.value = '1';
      els.inpBatchEnd.value = String(state.score.meta.numMeasures);
    });

    els.chkBatchUniform.addEventListener('change', () => {
      const uniform = els.chkBatchUniform.checked;
      els.batchT1Wrap.classList.toggle('hidden', uniform);
      els.lblBatchT0.innerHTML = uniform
        ? '區間速度 <span class="lbl-note">（一次套用至所有選取小節）</span>'
        : '起點速度 <span class="lbl-note">（區間起始小節速度）</span>';
    });
    els.slBatchT0.addEventListener('input', () => {
      els.valBatchT0.textContent = els.slBatchT0.value + '%';
    });
    els.slBatchT1.addEventListener('input', () => {
      els.valBatchT1.textContent = els.slBatchT1.value + '%';
    });
    els.chkBatchVol.addEventListener('change', () => {
      els.batchVolWrap.classList.toggle('hidden', !els.chkBatchVol.checked);
    });
    els.slBatchVol.addEventListener('input', () => {
      els.valBatchVol.textContent = els.slBatchVol.value + '%';
    });

    els.btnBatchApply.addEventListener('click', () => {
      if (!state.score) return;
      const [s, e] = sanitizeBatchRange();
      const t0 = parseInt(els.slBatchT0.value, 10) || 100;
      const t1 = els.chkBatchUniform.checked ? t0 : (parseInt(els.slBatchT1.value, 10) || t0);
      const applyVol = els.chkBatchVol.checked;
      const vol = parseInt(els.slBatchVol.value, 10) || 100;
      const span = Math.max(1, e - s);
      for (let m = s; m <= e; m++) {
        const idx = m - 1;
        const frac = (e === s) ? 0 : (m - s) / span;
        state.measureTempo[idx] = Math.round(t0 + (t1 - t0) * frac);
        if (applyVol) state.measureVol[idx] = vol;
      }
      syncInspectorUI();
      renderTempoCurveOverlay();
      savePracticeSettings();
      const desc = els.chkBatchUniform.checked ? `${t0}%` : `${t0}% → ${t1}%`;
      showToast(`已批量套用 m.${s}–${e} 速度：${desc}${applyVol ? `（音量 ${vol}%）` : ''}`);
    });

    els.btnBatchReset.addEventListener('click', () => {
      if (!state.score) return;
      const [s, e] = sanitizeBatchRange();
      for (let m = s; m <= e; m++) {
        const idx = m - 1;
        state.measureTempo[idx] = 100;
        state.measureBreath[idx] = 0;
        state.measureVol[idx] = 100;
      }
      syncInspectorUI();
      renderTempoCurveOverlay();
      savePracticeSettings();
      showToast(`已還原 m.${s}–${e} 為預設速度與力度`);
    });

    // Measure Inspector Controls
    els.slInspTempo.addEventListener('input', () => {
      if (!state.score) return;
      const v = parseInt(els.slInspTempo.value, 10);
      state.measureTempo[state.selectedMeasure] = v;
      els.valInspTempo.textContent = v + '%';
      renderTempoCurveOverlay();
      savePracticeSettings();
    });
    els.slInspBreath.addEventListener('input', () => {
      if (!state.score) return;
      const sec = parseInt(els.slInspBreath.value, 10) / 100;
      state.measureBreath[state.selectedMeasure] = sec;
      els.valInspBreath.textContent = sec.toFixed(2) + ' 秒';
      renderTempoCurveOverlay();
      savePracticeSettings();
    });
    els.slInspVol.addEventListener('input', () => {
      if (!state.score) return;
      const v = parseInt(els.slInspVol.value, 10);
      state.measureVol[state.selectedMeasure] = v;
      els.valInspVol.textContent = v + '%';
      savePracticeSettings();
    });

    els.btnPinRit.addEventListener('click', () => {
      if (!state.score) return;
      const m = state.selectedMeasure;
      const n = state.score.meta.numMeasures;
      state.measureTempo[m] = 88;
      if (m + 1 < n) state.measureTempo[m + 1] = 74;
      syncInspectorUI();
      renderTempoCurveOverlay();
      savePracticeSettings();
      showToast(`已套用漸慢收尾（m.${m + 1}）`);
    });
    els.btnPinPush.addEventListener('click', () => {
      if (!state.score) return;
      const m = state.selectedMeasure;
      state.measureTempo[m] = 112;
      syncInspectorUI();
      renderTempoCurveOverlay();
      savePracticeSettings();
      showToast(`已套用樂句推進（m.${m + 1} → 112%）`);
    });
    els.btnPinBreath.addEventListener('click', () => {
      if (!state.score) return;
      const m = state.selectedMeasure;
      state.measureBreath[m] = state.measureBreath[m] > 0 ? 0 : 0.35;
      syncInspectorUI();
      renderTempoCurveOverlay();
      savePracticeSettings();
      showToast(state.measureBreath[m] > 0 ? `已於 m.${m + 1} 尾加上 0.35 秒氣口` : `已移除 m.${m + 1} 氣口`);
    });
    els.btnPinReset.addEventListener('click', () => {
      if (!state.score) return;
      const m = state.selectedMeasure;
      state.measureTempo[m] = 100;
      state.measureBreath[m] = 0;
      state.measureVol[m] = 100;
      syncInspectorUI();
      renderTempoCurveOverlay();
      savePracticeSettings();
    });
    els.btnSetLoopA.addEventListener('click', () => {
      if (!state.score) return;
      state.loopStart = state.selectedMeasure + 1;
      if (state.loopEnd < state.loopStart) state.loopEnd = state.loopStart;
      state.loopEnabled = true;
      stopPlayback(true);
      rebuildActiveSequence();
      syncControlsFromState();
      renderHitboxes();
      savePracticeSettings();
      showToast(`循環起點 A = m.${state.loopStart}`);
    });
    els.btnSetLoopB.addEventListener('click', () => {
      if (!state.score) return;
      state.loopEnd = state.selectedMeasure + 1;
      if (state.loopStart > state.loopEnd) state.loopStart = state.loopEnd;
      state.loopEnabled = true;
      stopPlayback(true);
      rebuildActiveSequence();
      syncControlsFromState();
      renderHitboxes();
      savePracticeSettings();
      showToast(`循環終點 B = m.${state.loopEnd}`);
    });

    els.btnClearCurve.addEventListener('click', () => {
      if (!state.score) return;
      const n = state.score.meta.numMeasures;
      state.measureTempo = Array(n).fill(100);
      state.measureBreath = Array(n).fill(0);
      state.measureVol = Array(n).fill(100);
      syncInspectorUI();
      renderTempoCurveOverlay();
      savePracticeSettings();
      showToast('已清空所有小節調速曲線與氣口');
    });

    // Config Export / Import (.practice.json)
    els.btnExportCfg.addEventListener('click', () => {
      if (!state.score) return;
      savePracticeSettings();
      const raw = localStorage.getItem('sps_cfg_' + state.score.meta.id) || '{}';
      const blob = new Blob([raw], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = (state.score.meta.title || 'score').replace(/[^\w\u4e00-\u9fa5\-]+/g, '_') + '.practice.json';
      a.click();
      URL.revokeObjectURL(url);
      showToast('已匯出練習設定檔（不含任何音符）');
    });

    els.cfgInput.addEventListener('change', async e => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const cfg = JSON.parse(await f.text());
        applyPracticeConfigObject(cfg, true);
      } catch (_) {
        showToast('設定檔格式錯誤');
      }
      e.target.value = '';
    });

    // Scrubber
    els.slScrub.addEventListener('input', () => {
      const b = parseFloat(els.slScrub.value);
      if (state.holdMode && state.holdEvents.length) {
        let bestIdx = 0;
        let bestDiff = Infinity;
        for (let i = 0; i < state.holdEvents.length; i++) {
          const d = Math.abs(state.holdEvents[i].seqBeat - b);
          if (d < bestDiff) { bestDiff = d; bestIdx = i; }
        }
        activateHoldStep(bestIdx, false);
        return;
      }
      seekToBeat(b, false);
    });

    // Tone Drawer Controls
    els.selTimbre.addEventListener('change', () => { audio.timbre = els.selTimbre.value; });
    els.slMasterVol.addEventListener('input', () => {
      const v = parseInt(els.slMasterVol.value, 10);
      audio.masterVol = v / 100;
      els.valMasterVol.textContent = v + '%';
      audio.updateMix();
    });
    els.slWarmth.addEventListener('input', () => {
      const v = parseInt(els.slWarmth.value, 10);
      audio.warmth = v / 100;
      els.valWarmth.textContent = v + '%';
    });
    els.slReverb.addEventListener('input', () => {
      const v = parseInt(els.slReverb.value, 10);
      audio.reverbMix = v / 100;
      els.valReverb.textContent = v + '%';
      audio.updateMix();
    });
    els.slGate.addEventListener('input', () => {
      const v = parseInt(els.slGate.value, 10);
      audio.gate = v / 100;
      els.valGate.textContent = v + '%';
    });
    els.slAttack.addEventListener('input', () => {
      const v = parseInt(els.slAttack.value, 10);
      audio.attackScale = v / 100;
      els.valAttack.textContent = v + '%';
    });
    els.chkAutoscroll.addEventListener('change', () => {
      state.autoScroll = els.chkAutoscroll.checked;
    });

    // Keyboard Shortcuts
    global.addEventListener('keydown', e => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
      if (state.holdMode) {
        if (e.code === 'Space' || e.code === 'ArrowRight' || e.code === 'Enter') {
          e.preventDefault();
          stepHold(1);
          return;
        }
        if (e.code === 'ArrowLeft' || e.code === 'Backspace') {
          e.preventDefault();
          stepHold(-1);
          return;
        }
        if (e.code === 'KeyR') {
          e.preventDefault();
          toggleHoldMute();
          return;
        }
        if (e.code === 'Escape') {
          e.preventDefault();
          exitHoldMode();
          closeDrawers();
          return;
        }
      }
      if (e.code === 'Space') {
        e.preventDefault();
        if (state.tapMode) handleConductorTap();
        else startPlayback();
      } else if (e.code === 'Enter' && state.tapMode) {
        e.preventDefault();
        applyTapRubato();
      } else if (e.code === 'Escape') {
        if (state.tapMode) cancelTapRubato();
        closeDrawers();
      }
    });

    // Window resize -> re-index 2D coordinates cleanly
    let rTimer = null;
    global.addEventListener('resize', () => {
      clearTimeout(rTimer);
      rTimer = setTimeout(() => {
        updateLayoutUI();
        if (!state.score) return;
        const curW = Math.max(260, Math.floor((els.scoreWrap.clientWidth || 340) - 14));
        if (Math.abs(curW - state.lastRenderWidth) > 36) {
          renderScore();
        } else {
          build2DMeasureIndex();
          const ev = evaluateTempoAtBeat(state.currentBeat);
          renderPlayheadVisuals({ beat: state.currentBeat, bpm: ev.bpm, isCountIn: false, countInNum: 0, isBreath: false }, false);
        }
      }, 200);
    });
  }

  // =========================================================================
  // 11. Bootstrap
  // =========================================================================
  global.addEventListener('error', e => {
    if (e && e.message) showToast('執行錯誤：' + e.message);
  });
  global.addEventListener('unhandledrejection', e => {
    const msg = e && e.reason ? (e.reason.message || String(e.reason)) : '';
    if (msg) showToast('非同步錯誤：' + msg);
  });

  function boot() {
    bindEvents();
    updateLayoutUI();
    refreshLibraryUI();

    global.addEventListener('abcjs-ready', () => { if (state.score) renderScore(); });
    global.addEventListener('abcjs-fallback', () => { if (state.score) renderScore(); });

    // Load default built-in Romantic Quartet demo so it works immediately on open
    loadScoreFromXml(NS.XmlParser.makeDemoXml('adagio'), 'Demo_Adagio.musicxml', false);

    // Fallback timeout if CDN takes > 2.5s
    setTimeout(() => {
      if (state.score && !els.scoreCanvas.querySelector('svg')) {
        renderScore();
      }
    }, 2500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
