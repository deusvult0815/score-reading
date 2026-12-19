/* 弦樂練琴室 v1.3.1 — Pure Native Web Audio String Synthesizer, Drone & 25ms Lookahead Engine */
(function (global) {
  'use strict';

  const NS = global.ScoreStudio = global.ScoreStudio || {};

  function midiToFreq(midi) {
    return 440.0 * Math.pow(2, (midi - 69) / 12);
  }

  class StringAudioEngine {
    constructor() {
      this.ctx = null;
      this.masterGain = null;
      this.dryGain = null;
      this.wetGain = null;
      this.convolver = null;
      this.compressor = null;
      this.partNodes = new Map();
      this.activeVoices = new Set();
      this.holdVoices = [];

      // Drone state
      this.droneActive = false;
      this.droneNodes = null;
      this.dronePitchClass = 7; // G
      this.droneOctave = 3;
      this.droneVol = 0.35;

      // Global tone params
      this.timbre = 'strings'; // 'strings' | 'epiano' | 'pizz'
      this.masterVol = 0.85;
      this.warmth = 0.60;
      this.reverbMix = 0.35;
      this.gate = 0.95;
      this.attackScale = 1.0;

      // Score & mix references
      this.score = null;
      this.partVol = {};
      this.partMute = {};
      this.partSolo = {};
    }

    init() {
      if (!this.ctx) {
        const AC = global.AudioContext || global.webkitAudioContext;
        this.ctx = new AC();

        this.compressor = this.ctx.createDynamicsCompressor();
        this.compressor.threshold.value = -14;
        this.compressor.knee.value = 18;
        this.compressor.ratio.value = 3.0;
        this.compressor.attack.value = 0.012;
        this.compressor.release.value = 0.22;

        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = this.masterVol * 0.48;

        this.dryGain = this.ctx.createGain();
        this.wetGain = this.ctx.createGain();
        this.convolver = this.ctx.createConvolver();
        this.convolver.buffer = this._createHallImpulse(2.1, 2.5);

        this.dryGain.connect(this.compressor);
        this.convolver.connect(this.wetGain);
        this.wetGain.connect(this.compressor);
        this.compressor.connect(this.masterGain);
        this.masterGain.connect(this.ctx.destination);

        this._rebuildPartBuses();
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      this.updateMix();
    }

    _createHallImpulse(durationSec, decay) {
      const rate = this.ctx.sampleRate;
      const len = Math.floor(rate * durationSec);
      const buf = this.ctx.createBuffer(2, len, rate);
      for (let ch = 0; ch < 2; ch++) {
        const data = buf.getChannelData(ch);
        let lp = 0;
        for (let i = 0; i < len; i++) {
          const env = Math.pow(1 - i / len, decay);
          const white = Math.random() * 2 - 1;
          lp = lp * 0.74 + white * 0.26;
          data[i] = lp * env * 0.5;
        }
      }
      return buf;
    }

    setScore(score) {
      this.stopAllVoices();
      this.score = score;
      this.partVol = {};
      this.partMute = {};
      this.partSolo = {};
      score.parts.forEach(p => {
        this.partVol[p.id] = 1.0;
        this.partMute[p.id] = false;
        this.partSolo[p.id] = false;
      });
      if (this.ctx) this._rebuildPartBuses();
    }

    _rebuildPartBuses() {
      if (!this.ctx || !this.score) return;
      this.partNodes.forEach(node => {
        try { node.gainNode.disconnect(); } catch (_) {}
        if (node.panNode) { try { node.panNode.disconnect(); } catch (_) {} }
      });
      this.partNodes.clear();

      this.score.parts.forEach(p => {
        const gainNode = this.ctx.createGain();
        const panNode = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
        if (panNode) {
          panNode.pan.value = p.pan || 0;
          gainNode.connect(panNode);
          panNode.connect(this.dryGain);
          panNode.connect(this.convolver);
        } else {
          gainNode.connect(this.dryGain);
          gainNode.connect(this.convolver);
        }
        this.partNodes.set(p.id, { gainNode, panNode, profile: p.profile });
      });
      this.updateMix();
    }

    updateMix() {
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      this.masterGain.gain.setTargetAtTime(this.masterVol * 0.48, now, 0.025);
      this.dryGain.gain.setTargetAtTime(1.0 - this.reverbMix * 0.35, now, 0.025);
      this.wetGain.gain.setTargetAtTime(this.reverbMix * 0.82, now, 0.025);

      if (this.score) {
        const anySolo = this.score.parts.some(p => this.partSolo[p.id]);
        this.score.parts.forEach(p => {
          const bus = this.partNodes.get(p.id);
          if (!bus) return;
          const audible = !this.partMute[p.id] && (!anySolo || this.partSolo[p.id]);
          const target = audible ? (this.partVol[p.id] !== undefined ? this.partVol[p.id] : 1.0) : 0.0;
          bus.gainNode.gain.setTargetAtTime(target, now, 0.02);
        });
      }

      if (this.droneActive && this.droneNodes) {
        this.droneNodes.gain.gain.setTargetAtTime(this.droneVol * 0.26, now, 0.06);
      }
    }

    stopAllVoices() {
      this.stopSustainedNotes();
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      this.activeVoices.forEach(v => {
        try {
          v.gain.gain.cancelScheduledValues(now);
          v.gain.gain.setTargetAtTime(0.0001, now, 0.018);
          v.oscs.forEach(o => { try { o.stop(now + 0.08); } catch (_) {} });
        } catch (_) {}
      });
      this.activeVoices.clear();
    }

    // -----------------------------------------------------------------------
    // Intonation Drone (Warm Cello Fifth / Root Continuous Reference)
    // -----------------------------------------------------------------------
    setDrone(enabled, pitchClass, octave, vol) {
      if (pitchClass !== undefined) this.dronePitchClass = pitchClass;
      if (octave !== undefined) this.droneOctave = octave;
      if (vol !== undefined) this.droneVol = vol;

      if (!enabled) {
        this.droneActive = false;
        if (this.droneNodes && this.ctx) {
          const now = this.ctx.currentTime;
          const nodes = this.droneNodes;
          this.droneNodes = null;
          try {
            nodes.gain.gain.cancelScheduledValues(now);
            nodes.gain.gain.setTargetAtTime(0.0001, now, 0.08);
            nodes.oscs.forEach(o => o.stop(now + 0.35));
          } catch (_) {}
        }
        return;
      }

      this.init();
      const midi = (this.droneOctave + 1) * 12 + this.dronePitchClass;
      const freq = midiToFreq(midi);

      if (this.droneActive && this.droneNodes) {
        const now = this.ctx.currentTime;
        this.droneNodes.oscs[0].frequency.setTargetAtTime(freq, now, 0.04);
        this.droneNodes.oscs[1].frequency.setTargetAtTime(freq, now, 0.04);
        this.droneNodes.oscs[2].frequency.setTargetAtTime(freq * 1.5, now, 0.04); // pure fifth
        this.droneNodes.gain.gain.setTargetAtTime(this.droneVol * 0.26, now, 0.05);
        return;
      }

      this.droneActive = true;
      const ctx = this.ctx;
      const now = ctx.currentTime;
      const oRoot1 = ctx.createOscillator();
      const oRoot2 = ctx.createOscillator();
      const oFifth = ctx.createOscillator();
      oRoot1.type = 'triangle';
      oRoot2.type = 'sawtooth';
      oFifth.type = 'sine';

      oRoot1.frequency.setValueAtTime(freq, now);
      oRoot2.frequency.setValueAtTime(freq, now);
      oRoot2.detune.setValueAtTime(3.0, now);
      oFifth.frequency.setValueAtTime(freq * 1.5, now);

      const g1 = ctx.createGain(); g1.gain.value = 0.55;
      const g2 = ctx.createGain(); g2.gain.value = 0.16;
      const g3 = ctx.createGain(); g3.gain.value = 0.22;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(Math.min(900, freq * 3.2), now);
      lp.Q.value = 0.7;

      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, now);
      master.gain.linearRampToValueAtTime(this.droneVol * 0.26, now + 0.35);

      oRoot1.connect(g1); g1.connect(lp);
      oRoot2.connect(g2); g2.connect(lp);
      oFifth.connect(g3); g3.connect(lp);
      lp.connect(master);
      master.connect(this.dryGain);
      master.connect(this.convolver);

      oRoot1.start(now); oRoot2.start(now); oFifth.start(now);
      this.droneNodes = { gain: master, oscs: [oRoot1, oRoot2, oFifth] };
    }


    // -----------------------------------------------------------------------
    // Step-by-Step Sustained Intonation Hold (Pure Straight Long-Tone Synth)
    // -----------------------------------------------------------------------
    stopSustainedNotes() {
      if (!this.ctx || !this.holdVoices.length) {
        this.holdVoices = [];
        return;
      }
      const now = this.ctx.currentTime;
      const prev = this.holdVoices;
      this.holdVoices = [];
      prev.forEach(h => {
        try {
          h.gain.gain.cancelScheduledValues(now);
          h.gain.gain.setTargetAtTime(0.0001, now, 0.028);
          h.oscs.forEach(o => { try { o.stop(now + 0.14); } catch (_) {} });
        } catch (_) {}
      });
    }

    startSustainedNotes(notesList) {
      this.init();
      this.stopSustainedNotes();
      if (!Array.isArray(notesList) || !notesList.length) return;

      // Deduplicate identical (part, midi) pairs
      const seen = new Set();
      const unique = [];
      notesList.forEach(n => {
        const key = n.p + ':' + n.k;
        if (!seen.has(key)) {
          seen.add(key);
          unique.push(n);
        }
      });

      const ctx = this.ctx;
      const now = ctx.currentTime + 0.006;
      const polyScale = 1.0 / Math.sqrt(Math.max(1, unique.length));
      const baseGainMap = { violin1: 0.25, violin2: 0.22, viola: 0.22, cello: 0.25, bass: 0.27, piano: 0.22 };

      unique.forEach(note => {
        const bus = this.partNodes.get(note.p);
        const dest = bus ? bus.gainNode : this.dryGain;
        const profile = (bus && bus.profile) ? bus.profile : 'violin1';
        const freq = midiToFreq(note.k);

        // Pure straight tone (zero vibrato, 0-cent fundamentals) for crystal-clear intonation checking
        const oTri = ctx.createOscillator();
        const oSin = ctx.createOscillator();
        const oSaw = ctx.createOscillator();
        oTri.type = 'triangle';
        oSin.type = 'sine';
        oSaw.type = 'sawtooth';

        oTri.frequency.setValueAtTime(freq, now);
        oSin.frequency.setValueAtTime(freq, now);
        oSaw.frequency.setValueAtTime(freq, now);
        oSaw.detune.setValueAtTime(1.2, now); // tiny bow warmth without shifting pitch center

        const gTri = ctx.createGain(); gTri.gain.value = 0.56;
        const gSin = ctx.createGain(); gSin.gain.value = 0.34;
        const gSaw = ctx.createGain(); gSaw.gain.value = profile === 'bass' ? 0.14 : 0.16;

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        const warmMult = 0.50 + this.warmth * 0.95;
        const baseCut = profile === 'bass' ? 420 : (profile === 'cello' ? 880 : (profile === 'viola' ? 1380 : 1950));
        const cut = Math.min(3800, Math.max(240, Math.max(freq * 2.6, baseCut * warmMult)));
        lp.frequency.setValueAtTime(cut, now);
        lp.Q.value = 0.7;

        const body = ctx.createBiquadFilter();
        body.type = 'peaking';
        body.frequency.value = profile === 'bass' ? 130 : (profile === 'cello' ? 230 : (profile === 'viola' ? 360 : 520));
        body.Q.value = 1.0;
        body.gain.value = 2.2;

        const pGain = baseGainMap[profile] || 0.22;
        const targetAmp = Math.max(0.06, Math.min(0.42, pGain * polyScale * (note._holdWeight || 1.0)));

        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(targetAmp, now + 0.055);

        oTri.connect(gTri); gTri.connect(lp);
        oSin.connect(gSin); gSin.connect(lp);
        oSaw.connect(gSaw); gSaw.connect(lp);
        lp.connect(body);
        body.connect(env);
        env.connect(dest);

        oTri.start(now); oSin.start(now); oSaw.start(now);
        this.holdVoices.push({ gain: env, oscs: [oTri, oSin, oSaw] });
      });
    }

    // -----------------------------------------------------------------------
    // Woodblock Metronome & Count-in Click
    // -----------------------------------------------------------------------
    scheduleClick(audioTime, isDownbeat, isCountIn) {
      if (!this.ctx) return;
      const ctx = this.ctx;
      const t0 = Math.max(ctx.currentTime + 0.002, audioTime);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      const f = isCountIn
        ? (isDownbeat ? 1320 : 980)
        : (isDownbeat ? 1120 : 780);
      osc.frequency.setValueAtTime(f, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(isDownbeat ? 0.24 : 0.14, t0 + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.04);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.05);
      const h = { gain, oscs: [osc] };
      this.activeVoices.add(h);
      osc.onended = () => this.activeVoices.delete(h);
    }

    playTestArpeggio() {
      this.init();
      const now = this.ctx.currentTime + 0.03;
      const dest = this.dryGain;
      [62, 66, 69, 74].forEach((midi, i) => {
        this._playBowedVoice(midiToFreq(midi), now + i * 0.14, 0.42, 0.22, 0.18, dest, 'violin1', false, 1.0);
      });
    }

    // -----------------------------------------------------------------------
    // Note Scheduling with Full Expression & Timbre Selection
    // -----------------------------------------------------------------------
    scheduleNote(note, audioTime, durSec, volMult) {
      if (!this.ctx) return;
      const bus = this.partNodes.get(note.p);
      if (!bus) return;

      const freq = midiToFreq(note.k);
      const profile = bus.profile || 'violin1';
      const baseGainMap = { violin1: 0.23, violin2: 0.20, viola: 0.21, cello: 0.24, bass: 0.26, piano: 0.20 };
      const pGain = baseGainMap[profile] || 0.21;

      const accentBoost = note.ac ? 1.24 : (note.tn ? 1.06 : 1.0);
      const v0 = Math.max(0.05, Math.min(1.15, note.v0 * volMult * accentBoost));
      const v1 = Math.max(0.05, Math.min(1.15, note.v1 * volMult));

      if (note.pz || this.timbre === 'pizz') {
        this._playPizzicato(freq, audioTime, Math.min(1.0, Math.max(0.24, durSec)), pGain * v0 * 1.18, bus.gainNode, profile);
        return;
      }

      if (this.timbre === 'epiano') {
        this._playEPiano(freq, audioTime, Math.max(0.07, durSec * this.gate), pGain * v0 * 1.15, bus.gainNode);
        return;
      }

      if (note.tr > 0) {
        const playDur = Math.max(0.10, durSec * Math.max(0.92, this.gate));
        const tremHz = note.tr >= 3 ? 7.8 : (note.tr === 2 ? 6.0 : 4.4);
        this._playTremoloVoice(
          freq, audioTime, playDur,
          pGain * v0 * 0.92, pGain * v1 * 0.92,
          bus.gainNode, profile, tremHz
        );
        return;
      }

      let effGate = this.gate;
      if (note.st) effGate = Math.min(0.45, effGate * 0.5);
      else if (note.sl || note.tn || note.fm) effGate = Math.min(1.05, Math.max(effGate, 0.96));

      const playDur = Math.max(0.06, durSec * effGate);
      const atkMult = note.lj ? 0.35 : (note.ac ? 0.55 : this.attackScale);
      this._playBowedVoice(freq, audioTime, playDur, pGain * v0, pGain * v1, bus.gainNode, profile, false, atkMult);
    }

    _playBowedVoice(freq, t0, dur, amp0, amp1, dest, profile, isTrem, atkMult) {
      const ctx = this.ctx;
      const tStart = Math.max(ctx.currentTime + 0.002, t0);

      const oscTri = ctx.createOscillator();
      const oscSaw = ctx.createOscillator();
      const oscSin = ctx.createOscillator();
      oscTri.type = 'triangle';
      oscSaw.type = 'sawtooth';
      oscSin.type = 'sine';

      const detune = profile === 'bass' ? 3.0 : 4.2;
      oscTri.frequency.setValueAtTime(freq, tStart);
      oscSaw.frequency.setValueAtTime(freq, tStart);
      oscSin.frequency.setValueAtTime(freq, tStart);
      oscSaw.detune.setValueAtTime(detune, tStart);
      oscTri.detune.setValueAtTime(-detune * 0.5, tStart);

      const oscs = [oscTri, oscSaw, oscSin];

      if (!isTrem && dur > 0.38) {
        const lfo = ctx.createOscillator();
        const lfoGain = ctx.createGain();
        lfo.type = 'sine';
        lfo.frequency.value = profile === 'bass' ? 4.3 : (profile === 'cello' ? 4.9 : 5.3);
        const depth = profile === 'bass' ? 3.8 : 7.5;
        lfoGain.gain.setValueAtTime(0, tStart);
        lfoGain.gain.linearRampToValueAtTime(depth, tStart + Math.min(0.28, dur * 0.45));
        lfo.connect(lfoGain);
        lfoGain.connect(oscTri.detune);
        lfoGain.connect(oscSaw.detune);
        lfo.start(tStart);
        lfo.stop(tStart + dur + 0.22);
        oscs.push(lfo);
      }

      const gTri = ctx.createGain(); gTri.gain.value = profile === 'bass' ? 0.62 : 0.52;
      const gSaw = ctx.createGain(); gSaw.gain.value = profile === 'bass' ? 0.24 : 0.30;
      const gSin = ctx.createGain(); gSin.gain.value = 0.28;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      const warmMult = 0.52 + this.warmth * 1.15;
      const baseCut = profile === 'bass' ? 440 : (profile === 'cello' ? 920 : (profile === 'viola' ? 1450 : 2100));
      const dynBright = 0.68 + Math.min(1.0, (amp0 + amp1) * 1.8) * 0.68;
      const cut = Math.min(4800, Math.max(220, Math.max(freq * 2.5, baseCut * warmMult * dynBright)));
      lp.frequency.setValueAtTime(cut * 0.80, tStart);
      lp.frequency.linearRampToValueAtTime(cut, tStart + Math.min(0.12, dur * 0.32));
      lp.Q.value = 0.78;

      const body = ctx.createBiquadFilter();
      body.type = 'peaking';
      body.frequency.value = profile === 'bass' ? 130 : (profile === 'cello' ? 230 : (profile === 'viola' ? 360 : 520));
      body.Q.value = 1.1;
      body.gain.value = 2.8;

      const env = ctx.createGain();
      const rawAtk = isTrem ? 0.02 : Math.min(0.12, Math.max(0.028, dur * 0.2)) * atkMult;
      const atk = Math.min(dur * 0.45, Math.max(0.014, rawAtk));
      const rel = isTrem ? 0.04 : Math.min(0.20, Math.max(0.065, dur * 0.24));

      env.gain.setValueAtTime(0.0001, tStart);
      env.gain.linearRampToValueAtTime(Math.max(0.002, amp0), tStart + atk);
      if (dur > atk + 0.03) {
        env.gain.linearRampToValueAtTime(Math.max(0.002, amp1), tStart + dur);
      }
      env.gain.exponentialRampToValueAtTime(0.0001, tStart + dur + rel);

      oscTri.connect(gTri); gTri.connect(lp);
      oscSaw.connect(gSaw); gSaw.connect(lp);
      oscSin.connect(gSin); gSin.connect(lp);
      lp.connect(body);
      body.connect(env);
      env.connect(dest);

      const stopAt = tStart + dur + rel + 0.03;
      oscTri.start(tStart); oscSaw.start(tStart); oscSin.start(tStart);
      oscTri.stop(stopAt); oscSaw.stop(stopAt); oscSin.stop(stopAt);

      const handle = { gain: env, oscs };
      this.activeVoices.add(handle);
      oscTri.onended = () => {
        this.activeVoices.delete(handle);
        try { env.disconnect(); } catch (_) {}
      };
    }


    // Smooth Continuous Bowed Tremolo (1 continuous voice + AM/Filter LFO -> zero crackle/clipping on iPad/mobile)
    _playTremoloVoice(freq, t0, dur, amp0, amp1, dest, profile, tremHz) {
      const ctx = this.ctx;
      const tStart = Math.max(ctx.currentTime + 0.002, t0);

      const oscTri = ctx.createOscillator();
      const oscSaw = ctx.createOscillator();
      const oscSin = ctx.createOscillator();
      oscTri.type = 'triangle';
      oscSaw.type = 'sawtooth';
      oscSin.type = 'sine';

      const detune = profile === 'bass' ? 2.6 : 3.8;
      oscTri.frequency.setValueAtTime(freq, tStart);
      oscSaw.frequency.setValueAtTime(freq, tStart);
      oscSin.frequency.setValueAtTime(freq, tStart);
      oscSaw.detune.setValueAtTime(detune, tStart);
      oscTri.detune.setValueAtTime(-detune * 0.5, tStart);

      const gTri = ctx.createGain(); gTri.gain.value = profile === 'bass' ? 0.62 : 0.54;
      const gSaw = ctx.createGain(); gSaw.gain.value = profile === 'bass' ? 0.20 : 0.24;
      const gSin = ctx.createGain(); gSin.gain.value = 0.28;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      const warmMult = 0.50 + this.warmth * 1.05;
      const baseCut = profile === 'bass' ? 400 : (profile === 'cello' ? 840 : (profile === 'viola' ? 1320 : 1900));
      const dynBright = 0.68 + Math.min(1.0, (amp0 + amp1) * 1.6) * 0.58;
      const cut = Math.min(4000, Math.max(220, Math.max(freq * 2.4, baseCut * warmMult * dynBright)));
      lp.frequency.setValueAtTime(cut, tStart);
      lp.Q.value = 0.72;

      const body = ctx.createBiquadFilter();
      body.type = 'peaking';
      body.frequency.value = profile === 'bass' ? 130 : (profile === 'cello' ? 230 : (profile === 'viola' ? 360 : 520));
      body.Q.value = 1.0;
      body.gain.value = 2.4;

      // Smooth bow-stroke Amplitude Modulation (never hits 0, zero clicks)
      const tremGain = ctx.createGain();
      tremGain.gain.setValueAtTime(0.78, tStart);

      const amLfo = ctx.createOscillator();
      amLfo.type = 'sine';
      amLfo.frequency.setValueAtTime(tremHz, tStart);
      const amDepth = ctx.createGain();
      amDepth.gain.setValueAtTime(0.20, tStart); // smoothly oscillates 0.58 .. 0.98

      // Gentle bow-brightness shimmer synced to same LFO
      const filtDepth = ctx.createGain();
      filtDepth.gain.setValueAtTime(Math.min(420, cut * 0.18), tStart);

      amLfo.connect(amDepth);
      amDepth.connect(tremGain.gain);
      amLfo.connect(filtDepth);
      filtDepth.connect(lp.frequency);

      const env = ctx.createGain();
      const atk = Math.min(dur * 0.35, 0.055);
      const rel = Math.min(0.18, Math.max(0.06, dur * 0.2));

      env.gain.setValueAtTime(0.0001, tStart);
      env.gain.linearRampToValueAtTime(Math.max(0.002, amp0), tStart + atk);
      if (dur > atk + 0.03) {
        env.gain.linearRampToValueAtTime(Math.max(0.002, amp1), tStart + dur);
      }
      env.gain.exponentialRampToValueAtTime(0.0001, tStart + dur + rel);

      oscTri.connect(gTri); gTri.connect(lp);
      oscSaw.connect(gSaw); gSaw.connect(lp);
      oscSin.connect(gSin); gSin.connect(lp);
      lp.connect(body);
      body.connect(tremGain);
      tremGain.connect(env);
      env.connect(dest);

      const stopAt = tStart + dur + rel + 0.04;
      oscTri.start(tStart); oscSaw.start(tStart); oscSin.start(tStart); amLfo.start(tStart);
      oscTri.stop(stopAt); oscSaw.stop(stopAt); oscSin.stop(stopAt); amLfo.stop(stopAt);

      const oscs = [oscTri, oscSaw, oscSin, amLfo];
      const handle = { gain: env, oscs };
      this.activeVoices.add(handle);
      oscTri.onended = () => {
        this.activeVoices.delete(handle);
        try { env.disconnect(); amLfo.disconnect(); } catch (_) {}
      };
    }

    _playPizzicato(freq, t0, dur, amp, dest, profile) {
      const ctx = this.ctx;
      const tStart = Math.max(ctx.currentTime + 0.002, t0);
      const o1 = ctx.createOscillator();
      const o2 = ctx.createOscillator();
      o1.type = 'triangle';
      o2.type = 'sine';
      o1.frequency.setValueAtTime(freq, tStart);
      o2.frequency.setValueAtTime(freq * 2, tStart);

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      const bright = (profile === 'bass' || profile === 'cello') ? 950 : 2000;
      lp.frequency.setValueAtTime(bright * (0.7 + this.warmth * 0.55), tStart);
      lp.frequency.exponentialRampToValueAtTime(Math.max(180, freq * 1.6), tStart + Math.min(0.42, dur));

      const g2 = ctx.createGain(); g2.gain.value = 0.25;
      const env = ctx.createGain();
      const pDur = Math.min(0.62, dur);
      env.gain.setValueAtTime(0.0001, tStart);
      env.gain.linearRampToValueAtTime(Math.max(0.002, amp), tStart + 0.007);
      env.gain.exponentialRampToValueAtTime(0.0006, tStart + pDur);

      o1.connect(lp);
      o2.connect(g2); g2.connect(lp);
      lp.connect(env);
      env.connect(dest);

      o1.start(tStart); o2.start(tStart);
      o1.stop(tStart + pDur + 0.06); o2.stop(tStart + pDur + 0.06);

      const handle = { gain: env, oscs: [o1, o2] };
      this.activeVoices.add(handle);
      o1.onended = () => {
        this.activeVoices.delete(handle);
        try { env.disconnect(); } catch (_) {}
      };
    }

    _playEPiano(freq, t0, dur, amp, dest) {
      const ctx = this.ctx;
      const tStart = Math.max(ctx.currentTime + 0.002, t0);
      const o1 = ctx.createOscillator();
      const o2 = ctx.createOscillator();
      o1.type = 'sine';
      o2.type = 'triangle';
      o1.frequency.setValueAtTime(freq, tStart);
      o2.frequency.setValueAtTime(freq * 2, tStart);

      const g2 = ctx.createGain();
      g2.gain.setValueAtTime(0.22, tStart);
      g2.gain.exponentialRampToValueAtTime(0.001, tStart + Math.min(0.38, dur));

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, tStart);
      env.gain.linearRampToValueAtTime(Math.max(0.002, amp), tStart + 0.008);
      env.gain.exponentialRampToValueAtTime(Math.max(0.002, amp * 0.25), tStart + dur);
      env.gain.exponentialRampToValueAtTime(0.0001, tStart + dur + 0.06);

      o1.connect(env);
      o2.connect(g2); g2.connect(env);
      env.connect(dest);

      o1.start(tStart); o2.start(tStart);
      o1.stop(tStart + dur + 0.08); o2.stop(tStart + dur + 0.08);

      const handle = { gain: env, oscs: [o1, o2] };
      this.activeVoices.add(handle);
      o1.onended = () => {
        this.activeVoices.delete(handle);
        try { env.disconnect(); } catch (_) {}
      };
    }
  }

  NS.StringAudioEngine = StringAudioEngine;
})(window);
