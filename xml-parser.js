/* 弦樂練琴室 v1.2 — Browser-Native MusicXML / MXL Parser & ABC Generator */
(function (global) {
  'use strict';

  const NS = global.ScoreStudio = global.ScoreStudio || {};

  const STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const FIFTHS_TO_KEY = {
    '-7': 'Cb', '-6': 'Gb', '-5': 'Db', '-4': 'Ab', '-3': 'Eb', '-2': 'Bb', '-1': 'F',
    '0': 'C', '1': 'G', '2': 'D', '3': 'A', '4': 'E', '5': 'B', '6': 'F#', '7': 'C#'
  };
  const FIFTHS_TONIC_PC = {
    '-7': 11, '-6': 6, '-5': 1, '-4': 8, '-3': 3, '-2': 10, '-1': 5,
    '0': 0, '1': 7, '2': 2, '3': 9, '4': 4, '5': 11, '6': 6, '7': 1
  };
  const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
  const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];

  const DYN_LEVELS = {
    ppp: 0.16, pp: 0.25, p: 0.39, mp: 0.54, mf: 0.70, f: 0.86, ff: 0.98, fff: 1.08,
    fp: 0.88, sfz: 1.04, sf: 1.02, rfz: 1.0
  };

  const PART_COLORS = ['#D9534F', '#E0632B', '#2574A9', '#1E7E53', '#6C5CE7', '#8E5B32', '#0E7C7B'];

  function keyAlterMap(fifths) {
    const map = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
    if (fifths > 0) {
      for (let i = 0; i < Math.min(7, fifths); i++) map[SHARP_ORDER[i]] = 1;
    } else if (fifths < 0) {
      for (let i = 0; i < Math.min(7, -fifths); i++) map[FLAT_ORDER[i]] = -1;
    }
    return map;
  }

  function hashString(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return 'sc_' + h.toString(16);
  }

  // =========================================================================
  // 1. Native Zero-Dependency .mxl (ZIP) Extractor
  // =========================================================================
  async function inflateRaw(uint8) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('此瀏覽器不支援原生 .mxl 解壓縮，請在 MuseScore 匯出「未壓縮 .musicxml」檔。');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(uint8);
    writer.close();
    const resp = new Response(ds.readable);
    const buf = await resp.arrayBuffer();
    return new Uint8Array(buf);
  }

  async function extractXmlFromMxl(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    // Find End of Central Directory (0x06054b50)
    let eocdOffset = -1;
    const minOff = Math.max(0, bytes.length - 65558);
    for (let i = bytes.length - 22; i >= minOff; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      throw new Error('檔案不是有效的 .mxl 壓縮樂譜。');
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    const dec = new TextDecoder('utf-8');
    const entries = new Map();

    let ptr = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (view.getUint32(ptr, true) !== 0x02014b50) break;
      const method = view.getUint16(ptr + 10, true);
      const compSize = view.getUint32(ptr + 20, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localHeaderOff = view.getUint32(ptr + 42, true);
      const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
      entries.set(name, { name, method, compSize, localHeaderOff });
      ptr += 46 + nameLen + extraLen + commentLen;
    }

    async function readEntryText(entry) {
      const lh = entry.localHeaderOff;
      if (view.getUint32(lh, true) !== 0x04034b50) {
        throw new Error('ZIP 本地標頭損毀：' + entry.name);
      }
      const lNameLen = view.getUint16(lh + 26, true);
      const lExtraLen = view.getUint16(lh + 28, true);
      const dataStart = lh + 30 + lNameLen + lExtraLen;
      const compData = bytes.subarray(dataStart, dataStart + entry.compSize);
      let raw;
      if (entry.method === 0) {
        raw = compData;
      } else if (entry.method === 8) {
        raw = await inflateRaw(compData);
      } else {
        throw new Error('不支援的 ZIP 壓縮格式：' + entry.method);
      }
      return dec.decode(raw);
    }

    // Check META-INF/container.xml first
    let targetPath = null;
    if (entries.has('META-INF/container.xml')) {
      const containerXml = await readEntryText(entries.get('META-INF/container.xml'));
      const m = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/);
      const rawCand = m ? m[1].replace(/^\.\//, '') : '';
      let decCand = rawCand;
      try { decCand = decodeURIComponent(rawCand); } catch (_) {}
      if (rawCand && entries.has(rawCand)) targetPath = rawCand;
      else if (decCand && entries.has(decCand)) targetPath = decCand;
    }
    if (!targetPath) {
      for (const name of entries.keys()) {
        if (!name.startsWith('META-INF/') && /\.(musicxml|xml)$/i.test(name)) {
          targetPath = name;
          break;
        }
      }
    }
    if (!targetPath) {
      throw new Error('.mxl 壓縮檔中找不到樂譜 XML 檔案。');
    }
    return await readEntryText(entries.get(targetPath));
  }

  // =========================================================================
  // 2. Helper: Infer Instrument Metadata & Chinese Label
  // =========================================================================
  function guessInstrumentMeta(rawName, sound, clefSign, idx, totalParts) {
    const lower = (rawName + ' ' + sound).toLowerCase();
    let zh = rawName || ('聲部 ' + (idx + 1));
    let profile = 'violin1';

    if (/contrabass|double\s*bass|\bbass\b/.test(lower) && !/bassoon/.test(lower)) {
      zh = '低音提琴'; profile = 'bass';
    } else if (/cello|violoncello/.test(lower)) {
      zh = '大提琴'; profile = 'cello';
    } else if (/viola/.test(lower) || clefSign === 'C') {
      zh = '中提琴'; profile = 'viola';
    } else if (/violin\s*2|violine\s*2|vln\.?\s*2|2nd\s*violin/.test(lower)) {
      zh = '第二小提琴'; profile = 'violin2';
    } else if (/violin\s*1|violine\s*1|vln\.?\s*1|1st\s*violin/.test(lower)) {
      zh = '第一小提琴'; profile = 'violin1';
    } else if (/violin|violine/.test(lower)) {
      zh = idx === 1 ? '第二小提琴' : '小提琴';
      profile = idx === 1 ? 'violin2' : 'violin1';
    } else if (/piano|keyboard/.test(lower)) {
      zh = '鋼琴'; profile = 'piano';
    } else if (clefSign === 'F') {
      profile = 'cello';
    }

    const pan = totalParts <= 1 ? 0 : (-0.42 + (0.84 * idx) / Math.max(1, totalParts - 1));
    return {
      zh,
      en: rawName || zh,
      profile,
      pan: Number(pan.toFixed(2)),
      color: PART_COLORS[idx % PART_COLORS.length]
    };
  }

  // =========================================================================
  // 3. Playback Route Expansion (Repeats, Endings, D.S. al Coda, D.C., Fine)
  // =========================================================================
  function buildPlayOrders(part1Measures) {
    const n = part1Measures.length;
    const linearOrder = [];
    for (let i = 0; i < n; i++) {
      linearOrder.push({ step: i, measureIdx: i, measureNum: String(i + 1), pass: 1, label: '線性播放' });
    }

    // Collect markers per measure
    const markers = part1Measures.map((m, idx) => {
      let repFwd = false, repBwd = false;
      let endingStart = [], endingStop = false;
      let hasSegno = false, hasCoda = false, hasToCoda = false, hasDS = false, hasDC = false, hasFine = false;

      m.querySelectorAll('barline').forEach(bl => {
        const rep = bl.querySelector('repeat');
        if (rep) {
          const dir = rep.getAttribute('direction');
          if (dir === 'forward') repFwd = true;
          if (dir === 'backward') repBwd = true;
        }
        const end = bl.querySelector('ending');
        if (end) {
          const etype = end.getAttribute('type');
          const nums = (end.getAttribute('number') || '').split(',').map(x => parseInt(x.trim(), 10)).filter(Boolean);
          if (etype === 'start') endingStart = endingStart.concat(nums);
          if (etype === 'stop' || etype === 'discontinue') endingStop = true;
        }
      });

      m.querySelectorAll('direction').forEach(d => {
        const dt = d.querySelector('direction-type');
        const snd = d.querySelector('sound');
        if (dt) {
          if (dt.querySelector('segno')) hasSegno = true;
          if (dt.querySelector('coda')) hasCoda = true;
          dt.querySelectorAll('words').forEach(w => {
            const t = (w.textContent || '').trim().toLowerCase();
            if (/^d\.?\s*s\.?/.test(t)) hasDS = true;
            if (/^d\.?\s*c\.?/.test(t)) hasDC = true;
            if (/to\s*coda/.test(t)) hasToCoda = true;
            if (/^fine\b/.test(t)) hasFine = true;
          });
        }
        if (snd) {
          if (snd.getAttribute('segno')) hasSegno = true;
          if (snd.getAttribute('dalsegno')) hasDS = true;
          if (snd.getAttribute('dacapo')) hasDC = true;
          if (snd.getAttribute('tocoda')) hasToCoda = true;
          if (snd.getAttribute('coda')) hasCoda = true;
          if (snd.getAttribute('fine')) hasFine = true;
        }
      });

      return { idx, repFwd, repBwd, endingStart, endingStop, hasSegno, hasCoda, hasToCoda, hasDS, hasDC, hasFine };
    });

    const hasAnyJump = markers.some(x => x.repBwd || x.hasDS || x.hasDC);
    if (!hasAnyJump) {
      return { linearOrder, repeatOrder: linearOrder, hasRepeatJumps: false };
    }

    // Resolve Segno & Coda pair (handles OMR quirk where both To Coda and Coda use <coda/>)
    const segnoIdx = markers.findIndex(x => x.hasSegno);
    const codaIndices = markers.filter(x => x.hasCoda || x.hasToCoda).map(x => x.idx);
    let toCodaIdx = -1;
    let codaDestIdx = -1;
    if (codaIndices.length >= 2) {
      toCodaIdx = codaIndices[0];
      codaDestIdx = codaIndices[codaIndices.length - 1];
    } else if (codaIndices.length === 1) {
      codaDestIdx = codaIndices[0];
    }

    const repeatOrder = [];
    const visitedRepeatBwd = new Set();
    let jumpedDSDC = false;
    let i = 0;
    let currentPass = 1;
    let repeatStartIdx = 0;
    let guard = 0;

    while (i < n && guard < 600) {
      guard++;
      const mk = markers[i];

      if (mk.repFwd) {
        repeatStartIdx = i;
      }

      // Skip 1st ending on 2nd pass if endings exist
      if (mk.endingStart.length > 0 && !mk.endingStart.includes(currentPass)) {
        const nextEnd = markers.findIndex((x, k) => k > i && x.endingStart.includes(currentPass));
        if (nextEnd > i) {
          i = nextEnd;
          continue;
        }
      }

      // On D.S./D.C. return pass, if we reach the To Coda bar (start of bar), jump straight to Coda destination
      if (jumpedDSDC && toCodaIdx >= 0 && codaDestIdx > toCodaIdx && i === toCodaIdx) {
        i = codaDestIdx;
        continue;
      }

      let label = '主奏';
      if (jumpedDSDC && codaDestIdx >= 0 && i >= codaDestIdx) label = 'Coda 尾奏';
      else if (jumpedDSDC) label = 'D.S.／D.C. 返覆';
      else if (currentPass >= 2) label = '反覆第 ' + currentPass + ' 次';

      repeatOrder.push({
        step: repeatOrder.length,
        measureIdx: i,
        measureNum: String(i + 1),
        pass: jumpedDSDC ? 3 : currentPass,
        label
      });

      if (jumpedDSDC && mk.hasFine) {
        break;
      }

      if (mk.repBwd && !jumpedDSDC && !visitedRepeatBwd.has(i)) {
        visitedRepeatBwd.add(i);
        currentPass = 2;
        i = repeatStartIdx;
        continue;
      } else if (mk.repBwd && currentPass >= 2) {
        currentPass = 1;
      }

      if ((mk.hasDS || mk.hasDC) && !jumpedDSDC) {
        jumpedDSDC = true;
        currentPass = 1;
        i = (mk.hasDS && segnoIdx >= 0) ? segnoIdx : 0;
        continue;
      }

      i++;
    }

    return { linearOrder, repeatOrder, hasRepeatJumps: repeatOrder.length !== linearOrder.length };
  }

  // =========================================================================
  // 4. Safe Balanced ABC Notation Converter (Fixes Unclosed Hairpin Wedges)
  // =========================================================================
  function pitchToAbcToken(step, alter, octave, activeAlter, keyMap) {
    const expected = activeAlter[step + octave] !== undefined ? activeAlter[step + octave] : keyMap[step];
    let acc = '';
    if (alter !== expected) {
      if (alter === 2) acc = '^^';
      else if (alter === 1) acc = '^';
      else if (alter === 0) acc = '=';
      else if (alter === -1) acc = '_';
      else if (alter === -2) acc = '__';
      activeAlter[step + octave] = alter;
    }
    let letter = step.toUpperCase();
    if (octave >= 5) {
      letter = step.toLowerCase() + "'".repeat(octave - 5);
    } else if (octave <= 3) {
      letter = step.toUpperCase() + ','.repeat(4 - octave);
    }
    return acc + letter;
  }

  function formatAbcDur(durEighths) {
    // Base L:1/8; express clean fraction or integer
    const rounded = Math.round(durEighths * 12) / 12;
    if (Math.abs(rounded - 1) < 0.01) return '';
    if (Math.abs(rounded - Math.round(rounded)) < 0.01) return String(Math.round(rounded));
    if (Math.abs(rounded - 0.5) < 0.01) return '/2';
    if (Math.abs(rounded - 0.25) < 0.01) return '/4';
    if (Math.abs(rounded - 1.5) < 0.01) return '3/2';
    if (Math.abs(rounded - 0.75) < 0.01) return '3/4';
    if (Math.abs(rounded - 2.5) < 0.01) return '5/2';
    if (Math.abs(rounded - 3.5) < 0.01) return '7/2';
    // Fallback rational
    const num = Math.max(1, Math.round(rounded * 4));
    if (num % 4 === 0) return String(num / 4);
    if (num % 2 === 0) return (num / 2) + '/2';
    return num + '/4';
  }

  function convertPartToAbcMeasures(partEl, isTopPart) {
    const measures = Array.from(partEl.querySelectorAll('measure'));
    const out = [];
    let divisions = 4;
    let fifths = 0;
    let beats = 4;
    let beatType = 4;
    let keyMap = keyAlterMap(0);
    let openSlurs = 0;
    let openWedge = null; // 'cresc' | 'dim' | null

    measures.forEach((m, mIdx) => {
      const slursBefore = openSlurs;
      const wedgeBefore = openWedge;

      const attr = m.querySelector('attributes');
      if (attr) {
        const dEl = attr.querySelector('divisions');
        if (dEl) divisions = Math.max(1, parseInt(dEl.textContent, 10) || 4);
        const kEl = attr.querySelector('key > fifths');
        if (kEl) {
          fifths = parseInt(kEl.textContent, 10) || 0;
          keyMap = keyAlterMap(fifths);
        }
        const bEl = attr.querySelector('time > beats');
        const btEl = attr.querySelector('time > beat-type');
        if (bEl && btEl) {
          beats = parseInt(bEl.textContent, 10) || beats;
          beatType = parseInt(btEl.textContent, 10) || beatType;
        }
      }

      let leftBar = '';
      let rightBar = '|';
      m.querySelectorAll('barline').forEach(bl => {
        const loc = bl.getAttribute('location') || 'right';
        const bs = (bl.querySelector('bar-style') || {}).textContent || '';
        const rep = bl.querySelector('repeat');
        const repDir = rep ? rep.getAttribute('direction') : '';
        if (loc === 'left') {
          if (repDir === 'forward') leftBar = '|:';
        } else {
          if (repDir === 'backward') rightBar = ':|';
          else if (bs === 'light-light') rightBar = '||';
          else if (bs === 'light-heavy') rightBar = '|]';
        }
      });

      const activeAlter = {};
      const items = [];
      let pendingPre = [];
      let pendingCloseWedge = null;
      let trailingDS = '';
      let voice1Only = true;

      const children = Array.from(m.children);
      let inTuplet = false;
      let tupletRemain = 0;

      for (let c = 0; c < children.length; c++) {
        const ch = children[c];
        if (ch.tagName === 'backup') {
          voice1Only = false;
          continue;
        }
        if (!voice1Only) continue;

        if (ch.tagName === 'direction') {
          const dt = ch.querySelector('direction-type');
          if (!dt) continue;
          const dyn = dt.querySelector('dynamics');
          if (dyn && dyn.firstElementChild) {
            const dname = dyn.firstElementChild.tagName.toLowerCase();
            if (DYN_LEVELS[dname] !== undefined) pendingPre.push('!' + dname + '!');
          }
          const wedge = dt.querySelector('wedge');
          if (wedge) {
            const wt = wedge.getAttribute('type');
            if (wt === 'crescendo') {
              if (openWedge) pendingCloseWedge = openWedge;
              pendingPre.push('!<(!');
              openWedge = 'cresc';
            } else if (wt === 'diminuendo') {
              if (openWedge) pendingCloseWedge = openWedge;
              pendingPre.push('!>(!');
              openWedge = 'dim';
            } else if (wt === 'stop' && openWedge) {
              const closeTag = openWedge === 'cresc' ? '!<)!' : '!>)!';
              if (items.length > 0) {
                items[items.length - 1].postWedge = (items[items.length - 1].postWedge || '') + closeTag;
              } else {
                pendingPre.push(closeTag);
              }
              openWedge = null;
            }
          }
          const reh = dt.querySelector('rehearsal');
          if (reh && isTopPart) {
            const txt = (reh.textContent || '').trim().replace(/"/g, '');
            if (txt) pendingPre.push('"^[' + txt + ']"');
          }
          if (dt.querySelector('segno') && isTopPart) pendingPre.push('!segno!');
          if (dt.querySelector('coda') && isTopPart) pendingPre.push('!coda!');
          dt.querySelectorAll('words').forEach(w => {
            const txt = (w.textContent || '').trim().replace(/"/g, '');
            if (!txt) return;
            if (/^d\.?\s*s\.?$/i.test(txt)) {
              if (isTopPart) trailingDS = '!D.S.!';
            } else if (/^d\.?\s*c\.?$/i.test(txt)) {
              if (isTopPart) trailingDS = '!D.C.!';
            } else if (/^(pizz\.|arco|solo|soli|adagio|cantabile|rit\.|a tempo)$/i.test(txt)) {
              pendingPre.push('"^' + txt + '"');
            }
          });
        } else if (ch.tagName === 'note') {
          const voice = (ch.querySelector('voice') || {}).textContent || '1';
          if (voice !== '1') continue;
          if (ch.querySelector('grace')) continue;

          const isChord = !!ch.querySelector('chord');
          const isRest = !!ch.querySelector('rest');
          let durDiv = parseInt((ch.querySelector('duration') || {}).textContent || '0', 10);
          if (durDiv <= 0 && isRest) durDiv = divisions * 4;
          const timeMod = ch.querySelector('time-modification');
          const actualNotes = timeMod ? parseInt((timeMod.querySelector('actual-notes') || {}).textContent || '3', 10) : 1;
          const normalNotes = timeMod ? parseInt((timeMod.querySelector('normal-notes') || {}).textContent || '2', 10) : 1;

          let durEighths = (durDiv / divisions) * 2;
          if (timeMod && actualNotes === 3 && normalNotes === 2) {
            durEighths = durEighths * 1.5;
          }

          if (isChord && items.length > 0 && !isRest) {
            const pEl = ch.querySelector('pitch');
            if (pEl) {
              const stepEl = pEl.querySelector('step');
              const octEl = pEl.querySelector('octave');
              if (stepEl && octEl) {
                const step = (stepEl.textContent || 'C').trim().toUpperCase();
                const alter = parseInt((pEl.querySelector('alter') || {}).textContent || '0', 10);
                const oct = parseInt(octEl.textContent, 10) || 4;
                const tok = pitchToAbcToken(step, alter, oct, activeAlter, keyMap);
                items[items.length - 1].chordPitches.push(tok);
              }
            }
            continue;
          }

          let pre = '';
          if (pendingCloseWedge) {
            pre += (pendingCloseWedge === 'cresc' ? '!<)!' : '!>)!');
            pendingCloseWedge = null;
          }
          if (pendingPre.length) {
            pre += pendingPre.join('');
            pendingPre = [];
          }

          let slurStartCount = 0;
          let slurStopCount = 0;
          let decos = '';
          let tieStart = false;

          const notat = ch.querySelector('notations');
          if (notat) {
            notat.querySelectorAll('slur').forEach(s => {
              const st = s.getAttribute('type');
              if (st === 'start') slurStartCount++;
              else if (st === 'stop') slurStopCount++;
            });
            if (notat.querySelector('fermata')) decos += '!fermata!';
            if (notat.querySelector('technical > down-bow')) decos += '!downbow!';
            if (notat.querySelector('technical > up-bow')) decos += '!upbow!';
            if (notat.querySelector('articulations > tenuto')) decos += '!tenuto!';
            if (notat.querySelector('articulations > accent')) decos += '!>!';
            if (notat.querySelector('articulations > staccato')) decos += '.';
            if (notat.querySelector('ornaments > tremolo')) decos += '"^trem."';
          }
          ch.querySelectorAll('tie').forEach(t => {
            if (t.getAttribute('type') === 'start') tieStart = true;
          });

          const actualStarts = slurStartCount;
          openSlurs += actualStarts;
          const actualStops = Math.min(openSlurs, slurStopCount);
          openSlurs -= actualStops;

          let tripPrefix = '';
          if (timeMod && actualNotes === 3 && normalNotes === 2) {
            if (!inTuplet) {
              tripPrefix = '(3';
              inTuplet = true;
              tupletRemain = 3;
            }
            tupletRemain--;
            if (tupletRemain <= 0) inTuplet = false;
          } else {
            inTuplet = false;
            tupletRemain = 0;
          }

          let pitchStr = 'z';
          if (!isRest) {
            const pEl = ch.querySelector('pitch');
            if (pEl) {
              const stepEl = pEl.querySelector('step');
              const octEl = pEl.querySelector('octave');
              if (stepEl && octEl) {
                const step = (stepEl.textContent || 'C').trim().toUpperCase();
                const alter = parseInt((pEl.querySelector('alter') || {}).textContent || '0', 10);
                const oct = parseInt(octEl.textContent, 10) || 4;
                pitchStr = pitchToAbcToken(step, alter, oct, activeAlter, keyMap);
              }
            }
          }

          const beam1El = Array.from(ch.querySelectorAll('beam')).find(b => b.getAttribute('number') === '1');
          const beamTxt = beam1El ? beam1El.textContent : '';
          const noSpaceAfter = (beamTxt === 'begin' || beamTxt === 'continue') || inTuplet;

          items.push({
            pre,
            tripPrefix,
            slurOpen: '('.repeat(actualStarts),
            decos,
            chordPitches: [pitchStr],
            durStr: formatAbcDur(durEighths),
            tieStr: tieStart && !isRest ? '-' : '',
            slurClose: ')'.repeat(actualStops),
            postWedge: '',
            noSpaceAfter
          });
        }
      }

      if (mIdx === measures.length - 1) {
        if (openWedge && items.length > 0) {
          items[items.length - 1].postWedge += (openWedge === 'cresc' ? '!<)!' : '!>)!');
          openWedge = null;
        }
        if (openSlurs > 0 && items.length > 0) {
          items[items.length - 1].slurClose += ')'.repeat(openSlurs);
          openSlurs = 0;
        }
      }

      let body = '';
      for (let k = 0; k < items.length; k++) {
        const it = items[k];
        const noteCore = it.chordPitches.length > 1
          ? '[' + it.chordPitches.join('') + ']'
          : it.chordPitches[0];
        body += it.pre + it.postWedge + it.slurOpen + it.tripPrefix + it.decos + noteCore + it.durStr + it.tieStr + it.slurClose;
        if (!it.noSpaceAfter && k < items.length - 1) body += ' ';
      }
      if (!body.trim()) body = 'z8';

      out.push({
        leftBar,
        body: body.trim(),
        rightBar: trailingDS + rightBar,
        fifths,
        beats,
        beatType,
        slursBefore,
        slursAfter: openSlurs,
        wedgeBefore,
        wedgeAfter: openWedge
      });
    });

    return out;
  }

  // Build self-contained Per-System ABC chunks (solves iPadOS WebKit 4096px SVG blank-bottom bug & enables instant Zoom/barsPerLine reflow!)
  function buildAbcSystems(meta, parts, abcMeasuresByPart, barsPerLine, compactNames) {
    const bpl = Math.max(1, Math.min(8, parseInt(barsPerLine, 10) || 4));
    const totalM = meta.numMeasures;
    const systemLayout = [];
    for (let s = 0; s < totalM; s += bpl) {
      systemLayout.push({ startM: s, count: Math.min(bpl, totalM - s) });
    }

    function formatSystemRange(mList, start, count) {
      const segs = [];
      for (let i = start; i < start + count; i++) {
        const m = mList[i];
        if (!m) continue;
        let body = m.body;
        // Re-open any slur or wedge carried over from previous system
        if (i === start) {
          let prefix = '';
          if (m.wedgeBefore === 'cresc') prefix += '!<(!';
          else if (m.wedgeBefore === 'dim') prefix += '!>(!';
          if (m.slursBefore > 0) prefix += '('.repeat(Math.min(2, m.slursBefore));
          if (prefix) body = prefix + body;
        }
        // Close any slur or wedge left open at end of this system so SVG stays strictly balanced
        if (i === start + count - 1) {
          let suffix = '';
          if (m.slursAfter > 0) suffix += ')'.repeat(Math.min(2, m.slursAfter));
          if (m.wedgeAfter === 'cresc') body = body + ' !<)!';
          else if (m.wedgeAfter === 'dim') body = body + ' !>)!';
          if (suffix) body = body + suffix;
        }
        if (i === start) {
          segs.push((m.leftBar || '') + body + ' ' + m.rightBar);
        } else {
          if (m.leftBar === '|:') segs.push(':' + body + ' ' + m.rightBar);
          else segs.push(body + ' ' + m.rightBar);
        }
      }
      return segs.join(' ');
    }

    const p1List = abcMeasuresByPart[parts[0].id] || [];
    const systems = systemLayout.map((sys, sIdx) => {
      const firstM = p1List[sys.startM] || {};
      const sysFifths = firstM.fifths !== undefined ? firstM.fifths : meta.fifths;
      const sysKey = FIFTHS_TO_KEY[String(sysFifths)] || 'C';
      const sysTime = (firstM.beats || meta.beatsPerMeasure) + '/' + (firstM.beatType || meta.beatType);
      const isFirst = sIdx === 0;

      // Full score ABC for this single system
      const fullLines = ['X:1'];
      if (isFirst) {
        fullLines.push('T:' + meta.title);
        if (meta.composer) fullLines.push('C:' + meta.composer);
        fullLines.push('Q:1/4=' + Math.round(meta.baseTempo));
      }
      fullLines.push('M:' + sysTime);
      fullLines.push('L:1/8');
      fullLines.push('K:' + sysKey);
      fullLines.push('%%topspace ' + (isFirst ? '14' : '6'));
      if (isFirst) fullLines.push('%%musicspace 36');
      fullLines.push('%%sysstaffsep ' + (compactNames ? '36' : '42'));
      fullLines.push('%%barnumbers 1');
      if (!isFirst) fullLines.push('%%setbarnb ' + (sys.startM + 1));
      fullLines.push('%%staves [' + parts.map((_, idx) => idx + 1).join(' ') + ']');

      parts.forEach((p, idx) => {
        const lbl = (isFirst && !compactNames) ? p.zh : p.abbr;
        fullLines.push(`V:${idx + 1} name="${lbl}" snm="${p.abbr}" clef=${p.clef}`);
      });
      parts.forEach((p, idx) => {
        fullLines.push(`[V:${idx + 1}] ` + formatSystemRange(abcMeasuresByPart[p.id], sys.startM, sys.count));
      });

      // Individual part ABCs for this single system
      const partAbcs = {};
      parts.forEach(p => {
        const pLines = ['X:1'];
        if (isFirst) {
          pLines.push('T:' + meta.title + ' — ' + p.zh);
          if (meta.composer) pLines.push('C:' + meta.composer);
          pLines.push('Q:1/4=' + Math.round(meta.baseTempo));
        }
        pLines.push('M:' + sysTime);
        pLines.push('L:1/8');
        pLines.push('K:' + sysKey + ' clef=' + p.clef);
        pLines.push('%%topspace ' + (isFirst ? '14' : '6'));
        if (isFirst) pLines.push('%%musicspace 36');
        pLines.push('%%barnumbers 1');
        if (!isFirst) pLines.push('%%setbarnb ' + (sys.startM + 1));
        pLines.push(formatSystemRange(abcMeasuresByPart[p.id], sys.startM, sys.count));
        partAbcs[p.id] = pLines.join('\n');
      });

      return {
        sysIdx: sIdx,
        startM: sys.startM,
        count: sys.count,
        fullAbc: fullLines.join('\n'),
        partAbcs
      };
    });

    return { systemLayout, systems };
  }

  // =========================================================================
  // 5. Main MusicXML Parser Entry
  // =========================================================================
  function parseMusicXml(xmlText, fileName) {
    const cleanXml = String(xmlText || '').replace(/^\uFEFF/, '').trim();
    const parser = new DOMParser();
    const doc = parser.parseFromString(cleanXml, 'application/xml');
    if (doc.querySelector('parsererror')) {
      throw new Error('XML 解析失敗，請確認檔案為未壓縮且結構完整的 MusicXML。');
    }
    const root = doc.documentElement;
    const rootName = root ? (root.localName || root.tagName || '').toLowerCase() : '';
    if (!root || rootName !== 'score-partwise') {
      throw new Error('不支援此 XML 根標籤 <' + (rootName || 'unknown') + '>，請在 MuseScore 匯出標準 MusicXML（.musicxml）。');
    }

    // Metadata
    let title = (doc.querySelector('work > work-title') || {}).textContent || '';
    let subtitle = '';
    let composer = (doc.querySelector('identification > creator[type="composer"]') || {}).textContent || '';
    let arranger = (doc.querySelector('identification > creator[type="arranger"]') || {}).textContent || '';

    doc.querySelectorAll('credit').forEach(cr => {
      const ct = (cr.querySelector('credit-type') || {}).textContent || '';
      const words = Array.from(cr.querySelectorAll('credit-words')).map(w => (w.textContent || '').trim()).join(' ');
      if (ct === 'title' && !title) title = words;
      if (ct === 'subtitle' && !subtitle) subtitle = words;
      if (ct === 'composer' && !composer) composer = words;
    });
    if (!title) title = (fileName || '未命名樂譜').replace(/\.(musicxml|mxl|xml)$/i, '');

    // Parts list
    const scorePartEls = Array.from(doc.querySelectorAll('part-list > score-part'));
    const partEls = Array.from(doc.querySelectorAll('score-partwise > part'));
    if (partEls.length === 0) throw new Error('樂譜內找不到任何聲部（<part>）。');

    const part1Measures = Array.from(partEls[0].querySelectorAll('measure'));
    const numMeasures = part1Measures.length;
    if (numMeasures === 0) throw new Error('樂譜內找不到任何小節（<measure>）。');

    // Global key, meter, tempo from measure 1
    const firstAttr = part1Measures[0].querySelector('attributes');
    const fifths = firstAttr && firstAttr.querySelector('key > fifths')
      ? parseInt(firstAttr.querySelector('key > fifths').textContent, 10) || 0 : 0;
    const beatsPerMeasure = firstAttr && firstAttr.querySelector('time > beats')
      ? parseInt(firstAttr.querySelector('time > beats').textContent, 10) || 4 : 4;
    const beatType = firstAttr && firstAttr.querySelector('time > beat-type')
      ? parseInt(firstAttr.querySelector('time > beat-type').textContent, 10) || 4 : 4;

    // Detect tempo from metronome or sound tempo
    let baseTempo = 84;
    const metroPM = doc.querySelector('metronome > per-minute');
    const soundTempoEl = doc.querySelector('direction > sound[tempo]');
    if (metroPM && !isNaN(parseFloat(metroPM.textContent))) {
      baseTempo = parseFloat(metroPM.textContent);
    } else if (soundTempoEl && !isNaN(parseFloat(soundTempoEl.getAttribute('tempo')))) {
      baseTempo = parseFloat(soundTempoEl.getAttribute('tempo'));
    }
    // Check if tempo words say Adagio/Largo/Andante while sound was stuck at default 120
    const firstWords = Array.from(part1Measures[0].querySelectorAll('direction words'))
      .map(w => (w.textContent || '').toLowerCase()).join(' ');
    if (baseTempo === 120) {
      if (/adagio|largo|lento/.test(firstWords)) baseTempo = 56;
      else if (/andante/.test(firstWords)) baseTempo = 72;
      else if (/moderato/.test(firstWords)) baseTempo = 96;
    }

    const parts = partEls.map((pEl, idx) => {
      const pid = pEl.getAttribute('id') || ('P' + (idx + 1));
      const sp = scorePartEls.find(el => el.getAttribute('id') === pid);
      const rawName = sp ? ((sp.querySelector('part-name') || {}).textContent || '').trim() : '';
      const rawAbbr = sp ? ((sp.querySelector('part-abbreviation') || {}).textContent || '').trim() : '';
      const sound = sp ? ((sp.querySelector('score-instrument > instrument-sound') || {}).textContent || '').trim() : '';
      const clefSign = (pEl.querySelector('measure > attributes > clef > sign') || {}).textContent || 'G';
      const clef = clefSign === 'F' ? 'bass' : (clefSign === 'C' ? 'alto' : 'treble');
      const octEl = pEl.querySelector('measure > attributes > transpose > octave-change');
      const octShift = octEl ? (parseInt(octEl.textContent, 10) || 0) * 12 : 0;
      const metaInfo = guessInstrumentMeta(rawName, sound, clefSign, idx, partEls.length);

      return {
        id: pid,
        zh: metaInfo.zh,
        en: metaInfo.en,
        abbr: rawAbbr || metaInfo.zh.slice(0, 4),
        clef,
        octShift,
        color: metaInfo.color,
        pan: metaInfo.pan,
        profile: metaInfo.profile
      };
    });

    // Build playback orders (linear + repeat-expanded)
    const { linearOrder, repeatOrder, hasRepeatJumps } = buildPlayOrders(part1Measures);

    // Per-measure metadata: rehearsals, cues, fermatas, measure beats
    const rehearsals = [{ m: 0, label: '開場 m.1' }];
    const measureCues = Array.from({ length: numMeasures }, () => []);
    const measureFermatas = Array.from({ length: numMeasures }, () => false);
    const measureBeats = Array.from({ length: numMeasures }, () => beatsPerMeasure);

    let curBeats = beatsPerMeasure;
    part1Measures.forEach((m, mIdx) => {
      const bEl = m.querySelector('attributes > time > beats');
      const btEl = m.querySelector('attributes > time > beat-type');
      if (bEl && btEl) {
        const b = parseInt(bEl.textContent, 10) || curBeats;
        const bt = parseInt(btEl.textContent, 10) || 4;
        curBeats = b * (4 / bt);
      }
      measureBeats[mIdx] = curBeats;

      const reh = m.querySelector('direction > direction-type > rehearsal');
      if (reh && mIdx > 0) {
        const rt = (reh.textContent || '').trim();
        if (rt) rehearsals.push({ m: mIdx, label: '[' + rt + '] m.' + (mIdx + 1) });
      }
    });

    // Extract structured notes per printed measure (for roadmap-agnostic scheduling!)
    const notesByMeasure = Array.from({ length: numMeasures }, () => []);
    const abcMeasuresByPart = {};

    partEls.forEach((pEl, pIdx) => {
      const partInfo = parts[pIdx];
      const measures = Array.from(pEl.querySelectorAll('measure'));
      let divisions = 4;
      let curDyn = 0.70;
      let curPizz = false;
      let wedgeType = null; // 'cresc' | 'dim' | null
      let wedgeStartDyn = curDyn;
      let pendingTies = new Map(); // key = voice + ':' + midi -> noteObj

      measures.forEach((m, mIdx) => {
        if (mIdx >= numMeasures) return;
        const attr = m.querySelector('attributes');
        if (attr) {
          const dEl = attr.querySelector('divisions');
          if (dEl) divisions = Math.max(1, parseInt(dEl.textContent, 10) || 4);
        }

        let curDiv = 0;
        let lastNoteStartDiv = 0;
        let slurDepth = 0;

        Array.from(m.children).forEach(ch => {
          if (ch.tagName === 'backup') {
            const bd = parseInt((ch.querySelector('duration') || {}).textContent || '0', 10);
            curDiv = Math.max(0, curDiv - bd);
            return;
          }
          if (ch.tagName === 'forward') {
            const fd = parseInt((ch.querySelector('duration') || {}).textContent || '0', 10);
            curDiv += fd;
            return;
          }

          if (ch.tagName === 'direction') {
            const dt = ch.querySelector('direction-type');
            if (!dt) return;
            const dyn = dt.querySelector('dynamics');
            if (dyn && dyn.firstElementChild) {
              const dn = dyn.firstElementChild.tagName.toLowerCase();
              if (DYN_LEVELS[dn] !== undefined) {
                curDyn = DYN_LEVELS[dn];
              }
            }
            const wedge = dt.querySelector('wedge');
            if (wedge) {
              const wt = wedge.getAttribute('type');
              if (wt === 'crescendo') { wedgeType = 'cresc'; wedgeStartDyn = curDyn; }
              else if (wt === 'diminuendo') { wedgeType = 'dim'; wedgeStartDyn = curDyn; }
              else if (wt === 'stop') { wedgeType = null; }
            }
            dt.querySelectorAll('words').forEach(w => {
              const txt = (w.textContent || '').trim();
              const low = txt.toLowerCase();
              if (/pizz/.test(low)) curPizz = true;
              if (/arco/.test(low)) curPizz = false;
              if (/adagio|cantabile|solo|soli|pizz|arco|rit\.|dim\.|cresc\./.test(low)) {
                if (measureCues[mIdx].length < 2 && !measureCues[mIdx].includes(txt)) {
                  measureCues[mIdx].push(txt);
                }
              }
            });
            return;
          }

          if (ch.tagName !== 'note') return;
          if (ch.querySelector('grace')) return;

          const isChord = !!ch.querySelector('chord');
          const isRest = !!ch.querySelector('rest');
          let durDiv = parseInt((ch.querySelector('duration') || {}).textContent || '0', 10);
          if (durDiv <= 0 && isRest) durDiv = divisions * 4;
          const voice = (ch.querySelector('voice') || {}).textContent || '1';

          const startDiv = isChord ? lastNoteStartDiv : curDiv;
          if (!isChord) {
            lastNoteStartDiv = curDiv;
            curDiv += durDiv;
          }

          const startBeatInM = startDiv / divisions;
          const durBeats = durDiv / divisions;

          const notat = ch.querySelector('notations');
          const hasFermata = !!(notat && notat.querySelector('fermata'));
          if (hasFermata) measureFermatas[mIdx] = true;

          if (isRest) return;

          const pElPitch = ch.querySelector('pitch');
          if (!pElPitch) return;
          const stepEl = pElPitch.querySelector('step');
          const octEl = pElPitch.querySelector('octave');
          if (!stepEl || !octEl) return;
          const step = (stepEl.textContent || 'C').trim().toUpperCase();
          const alter = parseInt((pElPitch.querySelector('alter') || {}).textContent || '0', 10);
          const oct = parseInt(octEl.textContent, 10) || 4;
          const midi = (oct + 1) * 12 + (STEP_SEMI[step] || 0) + alter + partInfo.octShift;

          let trem = 0, tenuto = 0, accent = 0, stacc = 0;
          if (notat) {
            const trEl = notat.querySelector('ornaments > tremolo');
            if (trEl) trem = parseInt(trEl.textContent, 10) || 3;
            if (notat.querySelector('articulations > tenuto')) tenuto = 1;
            if (notat.querySelector('articulations > accent')) accent = 1;
            if (notat.querySelector('articulations > staccato')) stacc = 1;
            notat.querySelectorAll('slur').forEach(s => {
              if (s.getAttribute('type') === 'start') slurDepth++;
              else if (s.getAttribute('type') === 'stop') slurDepth = Math.max(0, slurDepth - 1);
            });
          }

          let v0 = curDyn;
          let v1 = curDyn;
          if (wedgeType === 'cresc') {
            v1 = Math.min(1.06, curDyn + 0.14);
            curDyn = Math.min(1.02, curDyn + 0.05);
          } else if (wedgeType === 'dim') {
            v1 = Math.max(0.20, curDyn - 0.14);
            curDyn = Math.max(0.22, curDyn - 0.05);
          }

          const ties = Array.from(ch.querySelectorAll('tie')).map(t => t.getAttribute('type'));
          const tieKey = voice + ':' + midi;
          const existing = pendingTies.get(tieKey);

          // Merge tied notes unless tremolo mode switches
          if (ties.includes('stop') && existing && existing.tr === trem) {
            existing.d = Number((existing.d + durBeats).toFixed(4));
            existing.v1 = Number(v1.toFixed(3));
            if (hasFermata) existing.fm = 1;
            if (!ties.includes('start')) {
              pendingTies.delete(tieKey);
            }
          } else {
            const isLegatoJoin = !!(ties.includes('stop') && existing && existing.tr !== trem);
            if (existing) pendingTies.delete(tieKey);

            const noteObj = {
              p: partInfo.id,
              m: mIdx,
              sb: Number(startBeatInM.toFixed(4)),
              d: Number(durBeats.toFixed(4)),
              k: midi,
              v0: Number(v0.toFixed(3)),
              v1: Number(v1.toFixed(3)),
              pz: curPizz ? 1 : 0,
              tr: trem,
              sl: slurDepth > 0 ? 1 : 0,
              tn: tenuto,
              ac: accent,
              st: stacc,
              fm: hasFermata ? 1 : 0,
              lj: isLegatoJoin ? 1 : 0
            };
            notesByMeasure[mIdx].push(noteObj);
            if (ties.includes('start')) {
              pendingTies.set(tieKey, noteObj);
            }
          }
        });
      });

      abcMeasuresByPart[partInfo.id] = convertPartToAbcMeasures(pEl, pIdx === 0);
    });

    // Sort notes inside each measure by start beat
    let totalNotes = 0;
    notesByMeasure.forEach(list => {
      list.sort((a, b) => a.sb - b.sb);
      totalNotes += list.length;
    });

    const meta = {
      id: hashString(title + '|' + numMeasures + '|' + parts.length + '|' + totalNotes),
      title: title.trim(),
      subtitle: subtitle.trim(),
      composer: [composer.trim(), arranger.trim()].filter(Boolean).join(' / '),
      baseTempo: Math.max(36, Math.min(180, Math.round(baseTempo))),
      fifths,
      keyName: FIFTHS_TO_KEY[String(fifths)] || 'C',
      tonicPc: FIFTHS_TONIC_PC[String(fifths)] !== undefined ? FIFTHS_TONIC_PC[String(fifths)] : 0,
      beatsPerMeasure,
      beatType,
      numMeasures,
      totalNotes,
      hasRepeatJumps
    };

    const { systemLayout, systems } = buildAbcSystems(meta, parts, abcMeasuresByPart, 4, false);

    return {
      meta,
      parts,
      linearOrder,
      repeatOrder,
      measureBeats,
      measureCues,
      measureFermatas,
      rehearsals,
      notesByMeasure,
      abcMeasuresByPart,
      systemLayout,
      systems
    };
  }

  // =========================================================================
  // 6. Built-In Public-Domain Demo Scores (Out-of-the-Box Testing)
  // =========================================================================
  function makeDemoXml(mode) {
    if (mode === 'repeat') {
      // Demo 2: 8-bar Baroque-style D Major Duet with Repeat |: m.3-6 :|
      return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>巴洛克卡農練習曲（反覆示範）</work-title></work>
  <identification><creator type="composer">Public Domain Study</creator></identification>
  <part-list>
    <score-part id="P1"><part-name>Violin 1</part-name><part-abbreviation>Vln.1</part-abbreviation></score-part>
    <score-part id="P2"><part-name>Violin 2</part-name><part-abbreviation>Vln.2</part-abbreviation></score-part>
    <score-part id="P3"><part-name>Violoncello</part-name><part-abbreviation>Vc.</part-abbreviation></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>84</per-minute></metronome></direction-type><sound tempo="84"/></direction>
      <direction><direction-type><dynamics><mf/></dynamics></direction-type></direction>
      <note><pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>C</step><alter>1</alter><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="3">
      <barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>
      <direction><direction-type><rehearsal>A</rehearsal></direction-type></direction>
      <direction><direction-type><wedge type="crescendo"/></direction-type></direction>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><notations><slur type="start"/></notations></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>A</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><notations><slur type="stop"/></notations></note>
      <direction><direction-type><wedge type="stop"/></direction-type></direction>
    </measure>
    <measure number="4">
      <direction><direction-type><dynamics><f/></dynamics></direction-type></direction>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
    </measure>
    <measure number="5">
      <note><pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>3</duration><voice>1</voice><type>quarter</type><dot/></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
    </measure>
    <measure number="6">
      <direction><direction-type><wedge type="diminuendo"/></direction-type></direction>
      <note><pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <direction><direction-type><wedge type="stop"/></direction-type></direction>
      <barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>
    </measure>
    <measure number="7">
      <direction><direction-type><rehearsal>B</rehearsal></direction-type></direction>
      <direction><direction-type><dynamics><mp/></dynamics></direction-type></direction>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>C</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
    </measure>
    <measure number="8">
      <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><fermata/></notations></note>
      <barline location="right"><bar-style>light-heavy</bar-style></barline>
    </measure>
  </part>
  <part id="P2">
    <measure number="1"><attributes><divisions>2</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <direction><direction-type><dynamics><mp/></dynamics></direction-type></direction>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="3"><barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="4">
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>C</step><alter>1</alter><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="5">
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="6">
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>
    </measure>
    <measure number="7">
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="8">
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><fermata/></notations></note>
      <barline location="right"><bar-style>light-heavy</bar-style></barline>
    </measure>
  </part>
  <part id="P3">
    <measure number="1"><attributes><divisions>2</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>
      <note><pitch><step>D</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>A</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>B</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>F</step><alter>1</alter><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="3"><barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>D</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="4">
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>A</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="5">
      <note><pitch><step>B</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="6">
      <note><pitch><step>A</step><octave>2</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type></note>
      <barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>
    </measure>
    <measure number="7">
      <note><pitch><step>B</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>A</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="8">
      <note><pitch><step>D</step><octave>2</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><fermata/></notations></note>
      <barline location="right"><bar-style>light-heavy</bar-style></barline>
    </measure>
  </part>
</score-partwise>`;
    }

    // Demo 1 (default): 8-bar Romantic String Quartet Adagio in G Major with dynamics, hairpins, pizz., tremolo, fermata
    return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>抒情柔板四重奏示範（Adagio in G）</work-title></work>
  <identification><creator type="composer">弦樂練琴室 內建公版示範</creator></identification>
  <part-list>
    <score-part id="P1"><part-name>Violin 1</part-name><part-abbreviation>Vln.1</part-abbreviation></score-part>
    <score-part id="P2"><part-name>Violin 2</part-name><part-abbreviation>Vln.2</part-abbreviation></score-part>
    <score-part id="P3"><part-name>Viola</part-name><part-abbreviation>Vla.</part-abbreviation></score-part>
    <score-part id="P4"><part-name>Violoncello</part-name><part-abbreviation>Vc.</part-abbreviation></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><key><fifths>1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <direction><direction-type><words>Adagio</words></direction-type><sound tempo="60"/></direction>
      <direction><direction-type><dynamics><mp/></dynamics></direction-type></direction>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type><notations><slur type="start"/><technical><down-bow/></technical></notations></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>3</duration><voice>1</voice><type>quarter</type><dot/></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>eighth</type><notations><slur type="stop"/></notations></note>
    </measure>
    <measure number="2">
      <direction><direction-type><wedge type="crescendo"/></direction-type></direction>
      <note><pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><notations><slur type="start"/><articulations><tenuto/></articulations></notations></note>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type><notations><slur type="stop"/></notations></note>
      <direction><direction-type><wedge type="stop"/></direction-type></direction>
    </measure>
    <measure number="3">
      <direction><direction-type><dynamics><mf/></dynamics></direction-type></direction>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>3</duration><voice>1</voice><type>quarter</type><dot/><notations><slur type="start"/></notations></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><notations><slur type="stop"/></notations></note>
    </measure>
    <measure number="4">
      <direction><direction-type><wedge type="diminuendo"/></direction-type></direction>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>half</type><dot/></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><notations><technical><up-bow/></technical></notations></note>
      <direction><direction-type><wedge type="stop"/></direction-type></direction>
    </measure>
    <measure number="5">
      <direction><direction-type><rehearsal>A</rehearsal></direction-type></direction>
      <direction><direction-type><dynamics><f/></dynamics></direction-type></direction>
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type><notations><slur type="start"/><articulations><tenuto/></articulations></notations></note>
      <note><pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><notations><slur type="stop"/></notations></note>
    </measure>
    <measure number="6">
      <direction><direction-type><wedge type="diminuendo"/></direction-type></direction>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><notations><slur type="start"/></notations></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type><notations><slur type="stop"/></notations></note>
      <direction><direction-type><wedge type="stop"/></direction-type></direction>
    </measure>
    <measure number="7">
      <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type><notations><slur type="start"/></notations></note>
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type><notations><slur type="stop"/></notations></note>
    </measure>
    <measure number="8">
      <direction><direction-type><dynamics><pp/></dynamics></direction-type></direction>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><fermata/></notations></note>
      <barline location="right"><bar-style>light-heavy</bar-style></barline>
    </measure>
  </part>
  <part id="P2">
    <measure number="1"><attributes><divisions>2</divisions><key><fifths>1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="3">
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
    </measure>
    <measure number="4">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="5">
      <direction><direction-type><dynamics><mf/></dynamics></direction-type></direction>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><ornaments><tremolo type="single">3</tremolo></ornaments></notations></note>
    </measure>
    <measure number="6">
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="7">
      <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="8">
      <direction><direction-type><dynamics><pp/></dynamics></direction-type></direction>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><fermata/></notations></note>
      <barline location="right"><bar-style>light-heavy</bar-style></barline>
    </measure>
  </part>
  <part id="P3">
    <measure number="1"><attributes><divisions>2</divisions><key><fifths>1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>C</sign><line>3</line></clef></attributes>
      <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="3">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="4">
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="5">
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><ornaments><tremolo type="single">3</tremolo></ornaments></notations></note>
    </measure>
    <measure number="6">
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="7">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="8">
      <note><pitch><step>B</step><octave>3</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><fermata/></notations></note>
      <barline location="right"><bar-style>light-heavy</bar-style></barline>
    </measure>
  </part>
  <part id="P4">
    <measure number="1"><attributes><divisions>2</divisions><key><fifths>1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>
      <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>G</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type></note>
    </measure>
    <measure number="3">
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>B</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="4">
      <note><pitch><step>D</step><octave>3</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type></note>
    </measure>
    <measure number="5">
      <direction><direction-type><words>pizz.</words></direction-type></direction>
      <note><pitch><step>E</step><octave>2</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>B</step><octave>2</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>E</step><octave>3</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>B</step><octave>2</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>
    </measure>
    <measure number="6">
      <direction><direction-type><words>arco</words></direction-type></direction>
      <note><pitch><step>D</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="7">
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
      <note><pitch><step>D</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>half</type></note>
    </measure>
    <measure number="8">
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>8</duration><voice>1</voice><type>whole</type><notations><fermata/></notations></note>
      <barline location="right"><bar-style>light-heavy</bar-style></barline>
    </measure>
  </part>
</score-partwise>`;
  }

  NS.XmlParser = {
    extractXmlFromMxl,
    parseMusicXml,
    buildAbcSystems,
    makeDemoXml
  };
})(window);
