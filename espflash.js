/* espflash.js - FluidNC per USB auf einen ESP32 (WROOM) laden, ohne die Webseite von FluidNC.
 *
 * Fenster „FluidNC auf ESP32", erreichbar aus dem Fenster „Maschineneinstellungen".
 * Drei Aufgaben: Erstinstallation (Flash löschen, Firmware + Dateisystem schreiben), Firmware
 * aktualisieren (Dateisystem und damit config.yaml bleiben) und nur die config.yaml laden.
 *
 *   Schreiben:  esptool_lib.js (window.ESPTOOL), Prüfung per MD5 durch esptool-js
 *   Firmware:   fluidnc_fw.js (window.FLUIDNC_FW), geht deshalb auch ohne Internet
 *   config.yaml: über die laufende Firmware mit $Xmodem/Receive (XMODEM-CRC)
 */
(function () {
  'use strict';
  const T = s => (window.I18N ? window.I18N.t(s) : s);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const enc = new TextEncoder(), dec = new TextDecoder();
  const BAUD = 115200, MIN_FLASH = 4 * 1024 * 1024, MAX_YAML = 60000;
  // Lesbarer Sicherheitsstatus: Bei aktivem Secure Boot macht das Schreiben den ESP32 unbrauchbar.
  // Erlaubte Werte wie in checksecurity.bat des FluidNC-Pakets.
  const FUSE_REG = 0x3ff5a018, FUSE_OK = [0, 4];

  // ---------- Serielle Leitung für die laufende Firmware ----------
  class Line {
    constructor(port) { this.port = port; this.txt = ''; this.wake = null; this.on = false; }
    async open() {
      await this.port.open({ baudRate: BAUD });
      this.on = true; this.loop = this._read();
      this.writer = this.port.writable.getWriter();
    }
    async _read() {
      while (this.on && this.port.readable) {
        try {
          this.reader = this.port.readable.getReader();
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) { this.on = false; break; }
            // Byteweise (Latin-1): ACK/NAK/CAN müssen erhalten bleiben.
            for (const b of value) this.txt += String.fromCharCode(b);
            if (this.wake) this.wake();
          }
        } catch (e) { /* Framing-Fehler beim Neustart: neuer Lesestrom */ await sleep(5); }
        finally { try { this.reader.releaseLock(); } catch (e) {} }
      }
    }
    write(data) { return this.writer.write(typeof data === 'string' ? enc.encode(data) : data); }
    // Wartet, bis test(txt) etwas Wahres liefert; null = Zeit abgelaufen.
    async until(test, ms) {
      const end = performance.now() + ms;
      for (;;) {
        const r = test(this.txt); if (r) return r;
        const left = end - performance.now(); if (left <= 0) return null;
        await new Promise(res => { const t = setTimeout(res, Math.min(left, 200)); this.wake = () => { clearTimeout(t); res(); }; });
        this.wake = null;
      }
    }
    // Neustart über EN (RTS) mit freiem GPIO0 (DTR aus) = normales Programm, nicht Bootloader.
    async reset() {
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
      await sleep(120); this.txt = '';
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
    }
    async close() {
      this.on = false;
      try { await this.reader.cancel(); } catch (e) {}
      try { await this.loop; } catch (e) {}
      try { await this.writer.abort(); } catch (e) {}
      try { this.writer.releaseLock(); } catch (e) {}
      try { await this.port.close(); } catch (e) {}
    }
  }

  function crc16(b) {
    let c = 0;
    for (const x of b) { c ^= x << 8; for (let i = 0; i < 8; i++) c = c & 0x8000 ? (c << 1 ^ 0x1021) & 0xffff : c << 1 & 0xffff; }
    return c;
  }

  // MD5 (RFC 1321) als Hex: esptool-js vergleicht damit den geschriebenen Flash mit der Datei.
  function md5(b) {
    const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0);
    const R = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    const len = (b.length + 72 >> 6) * 64, d = new Uint8Array(len), dv = new DataView(d.buffer), M = new Int32Array(16);
    d.set(b); d[b.length] = 0x80; dv.setUint32(len - 8, b.length * 8, true);
    let h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
    for (let o = 0; o < len; o += 64) {
      for (let i = 0; i < 16; i++) M[i] = dv.getInt32(o + i * 4, true);
      let [A, B, C, D] = h;
      for (let i = 0; i < 64; i++) {
        const q = i >> 4;
        const f = q === 0 ? B & C | ~B & D : q === 1 ? D & B | ~D & C : q === 2 ? B ^ C ^ D : C ^ (B | ~D);
        const g = q === 0 ? i : q === 1 ? (5 * i + 1) % 16 : q === 2 ? (3 * i + 5) % 16 : 7 * i % 16;
        const x = A + f + K[i] + M[g] | 0, r = R[q * 4 + i % 4];
        A = D; D = C; C = B; B = B + (x << r | x >>> 32 - r) | 0;
      }
      h = [h[0] + A | 0, h[1] + B | 0, h[2] + C | 0, h[3] + D | 0];
    }
    const out = new DataView(new ArrayBuffer(16)); h.forEach((v, i) => out.setInt32(i * 4, v, true));
    return [...new Uint8Array(out.buffer)].map(x => x.toString(16).padStart(2, '0')).join('');
  }

  // Datei per XMODEM-CRC senden. Der Empfänger beginnt mit „C".
  async function xmodemSend(line, data, onProg) {
    const answer = async ms => {
      const r = await line.until(s => { const m = s.match(/[\x06\x15\x18]/); return m && m[0]; }, ms);
      line.txt = ''; return r;
    };
    // 1024er-Blöcke: FluidNC prüft vor jedem Block den freien Speicher, das kostet Zeit. Nach drei
    // gestörten Versuchen weiter mit 128. Lange Wartezeit, damit kein Block doppelt quittiert wird.
    let big = true;
    for (let pos = 0, no = 1; pos < data.length; no++) {
      let ok = false, size = 0;
      for (let t = 0; t < 8 && !ok; t++) {
        if (t === 3) big = false;
        size = big && data.length - pos > 128 ? 1024 : 128;
        const p = new Uint8Array(size + 5).fill(0x1a);
        p[0] = size === 1024 ? 2 : 1; p[1] = no & 255; p[2] = 255 - p[1];
        p.set(data.subarray(pos, pos + size), 3);
        const c = crc16(p.subarray(3, size + 3)); p[size + 3] = c >> 8; p[size + 4] = c & 255;
        line.txt = ''; await line.write(p);
        const a = await answer(10000);
        if (a === '\x18') throw new Error(T('Der ESP32 hat die Übertragung abgebrochen (Speicher voll?).'));
        ok = a === '\x06';
      }
      if (!ok) throw new Error(T('Übertragung der Konfiguration gestört. Kabel prüfen und noch einmal versuchen.'));
      pos += size; onProg(Math.min(1, pos / data.length));
    }
    for (let t = 0; t < 5; t++) {
      line.txt = ''; await line.write(new Uint8Array([4]));
      // Text nicht verwerfen: direkt nach dem ACK folgt „Received … bytes".
      if (await line.until(s => s.indexOf('\x06') >= 0, 10000)) return;
    }
    throw new Error(T('Übertragung der Konfiguration gestört. Kabel prüfen und noch einmal versuchen.'));
  }

  const BANNER = /(^|\n)Grbl [^\n]*\r?\n/;
  // Meldungen des Starts auswerten: Name der Maschine, Fehler und Warnungen.
  function readBoot(txt) {
    const pick = re => [...txt.matchAll(re)].map(m => m[1].trim());
    const uniq = a => [...new Set(a)];
    return {
      version: (txt.match(/FluidNC v?(\d[\w.-]*)/) || [])[1] || '',
      machine: pick(/\[MSG:INFO: Machine (.*?)\]\r?\n/g)[0] || '',
      errors: uniq(pick(/\[MSG:ERR: (.*?)\]\r?\n/g)), warnings: uniq(pick(/\[MSG:WARN: (.*?)\]\r?\n/g))
    };
  }
  async function boot(line, probe) {
    await line.reset();
    // probe: Ohne jede FluidNC-Meldung nach 12 s läuft dort etwas anderes; sonst Zeit lassen (der erste
    // Start richtet den Speicher ein).
    const t0 = performance.now();
    const r = await line.until(s => BANNER.test(s) ? 'ok' : probe && performance.now() - t0 > 12000 && !s.includes('[MSG:') ? 'none' : '', 40000);
    const ok = r === 'ok';
    await sleep(300);                                 // Nachzügler (Meldungen direkt nach der Begrüßung)
    return Object.assign(readBoot(line.txt), { ok: ok && /FluidNC/.test(line.txt), txt: line.txt });
  }
  async function command(line, cmd) {
    line.txt = ''; await line.write(cmd + '\n');
    const r = await line.until(s => (s.match(/(?:^|\n)(ok|error:?\s*\d*[^\r\n]*)\r?\n/) || [])[1], 5000);
    if (r !== 'ok') throw new Error(cmd + ': ' + (r || T('keine Antwort')));
  }

  async function sendConfig(line, data, ui) {
    await command(line, '$Config/Filename=config.yaml');
    line.txt = ''; await line.write('$Xmodem/Receive=config.yaml\n');
    if (!await line.until(s => /(^|\n)C+$/.test(s), 25000)) throw new Error(T('Der ESP32 nimmt keine Datei an. Bitte noch einmal versuchen.'));
    await xmodemSend(line, data, ui.progress);
    // Erst mit dem „ok" ist die Datei geschlossen. Ein Neustart davor hinterlässt eine leere config.yaml.
    const got = await line.until(s => (s.match(/Received (\d+) bytes[^\n]*\n(?:[^\n]*\n)*?ok\r?\n/) || [])[1], 20000);
    if (+got !== data.length) throw new Error(T('Die Konfiguration kam nicht vollständig an. Bitte noch einmal laden.'));
  }

  // ---------- Firmware ----------
  async function unpack(img) {
    const bin = atob(img.gz64), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const out = new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    if (out.length !== img.size) throw new Error(T('Firmware-Datei beschädigt: ') + img.name);
    return out;
  }

  async function flash(port, first, ui) {
    const imgs = window.FLUIDNC_FW.images.filter(i => first || !i.fs);
    const files = [];
    for (const i of imgs) files.push({ data: await unpack(i), address: i.at });
    const total = files.reduce((s, f) => s + f.data.length, 0);
    let transport, loader, err;
    // Erst schnell, bei schlechtem Kabel/USB-Wandler langsam. Bis hier wird nichts geschrieben.
    for (const baud of [460800, BAUD]) {
      ui.step(T('Verbinde mit dem ESP32 …'));
      transport = new window.ESPTOOL.Transport(port, false);
      transport.trace = () => {};                     // sonst wird jede Zeile in die Browser-Konsole geschrieben
      loader = new window.ESPTOOL.ESPLoader({ transport, baudrate: baud, romBaudrate: BAUD,
        terminal: { clean() {}, writeLine: ui.log, write: ui.log } });
      try { await loader.main(); err = null; break; }
      catch (e) { err = e; ui.log(String(e && e.message || e)); try { await transport.disconnect(); } catch (x) {} }
    }
    if (err) throw new Error(T('Keine Verbindung zum ESP32. Halte die Taste BOOT auf der Platine gedrückt, starte erneut und lass sie los, sobald das Schreiben beginnt. Prüfe auch, ob es ein USB-Datenkabel ist.'));
    try {
      const chip = loader.chip && loader.chip.CHIP_NAME;
      if (chip !== 'ESP32') throw new Error(T('Falscher Chip: ') + chip + T('. Diese Firmware ist nur für ESP32 (WROOM/WROVER). Es wurde nichts geschrieben.'));
      if (loader.secureDownloadMode || FUSE_OK.indexOf(await loader.readReg(FUSE_REG) >>> 0) < 0)
        throw new Error(T('Auf diesem ESP32 ist Secure Boot aktiv. FluidNC würde ihn unbrauchbar machen. Es wurde nichts geschrieben.'));
      const size = await loader.detectFlashSize();
      if (!size || loader.flashSizeBytes(size) < MIN_FLASH)
        throw new Error(T('Der Speicher des ESP32 ist zu klein oder nicht lesbar (nötig: 4 MB). Es wurde nichts geschrieben.'));
      if (first) { ui.step(T('Lösche den ESP32 …')); await loader.eraseFlash(); }
      ui.step(T('Schreibe FluidNC …'));
      const before = files.map((f, i) => files.slice(0, i).reduce((s, x) => s + x.data.length, 0));
      await loader.writeFlash({ fileArray: files, flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep', eraseAll: false, compress: true, calculateMD5Hash: md5,
        reportProgress: (i, w) => ui.progress((before[i] + w) / total) });
    } finally {
      try { await loader.after('hard_reset'); } catch (e) {}
      try { await transport.disconnect(); } catch (e) {}
    }
  }

  // Alles nacheinander. mode: 'first' | 'update' | 'config'
  async function run(port, mode, yaml, ui) {
    if (mode !== 'config') await flash(port, mode === 'first', ui);
    const line = new Line(port);
    await line.open();
    try {
      ui.step(T('Starte FluidNC …'));
      let b = await boot(line, mode === 'config'); ui.log(b.txt);
      if (!b.ok) throw new Error(mode === 'config'
        ? T('Auf diesem ESP32 antwortet kein FluidNC. Wähle zuerst „Erstinstallation“.')
        : T('FluidNC ist geschrieben, meldet sich aber nicht. Drücke die Taste EN/RESET auf der Platine und lade dann nur die Konfiguration.'));
      if (yaml) {
        ui.step(T('Übertrage die Konfiguration …'));
        await sendConfig(line, yaml, ui);
        ui.step(T('Neustart und Prüfung der Konfiguration …'));
        b = await boot(line); ui.log(b.txt);
        if (!b.ok) throw new Error(T('Die Konfiguration ist geladen, aber FluidNC meldet sich danach nicht. Prüfe die .yaml-Datei.'));
      }
      return b;
    } finally { await line.close(); }
  }

  // Grobe Prüfung vor dem Senden; den Rest prüft FluidNC beim Neustart.
  function checkYaml(u8) {
    if (u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) u8 = u8.subarray(3);      // BOM stört FluidNC
    const s = dec.decode(u8);
    if (!u8.length || u8.length > MAX_YAML || !/^axes:/m.test(s)) return { err: T('Das ist keine FluidNC-Konfiguration (Abschnitt „axes:“ fehlt).') };
    if (/^\s*\t/m.test(s)) return { err: T('Die Datei enthält Tabulatoren am Zeilenanfang. FluidNC erlaubt nur Leerzeichen.') };
    const c = App.state.cfg, need = [c.axX, c.axY, c.axU, c.axV].map(a => a.toUpperCase());
    const miss = need.filter(a => !new RegExp('^\\s+' + a + ':', 'mi').test(s));
    return { data: u8, name: ((s.match(/^name:\s*(.+)$/m) || [])[1] || '').trim(), miss };
  }

  // ---------- Fenster ----------
  let bd = null, busy = false, yaml = null, label = () => {};
  function el(tag, props, ...kids) { const e = Object.assign(document.createElement(tag), props || {}); e.append(...kids); return e; }

  function openWin() {
    if (bd) bd.remove();
    yaml = null;
    const file = el('input', { type: 'file', accept: '.yaml,.yml', id: 'espYaml' });
    const info = el('div', { className: 'esp-hint', id: 'espYamlInfo' });
    const mode = (v, t, d, on) => el('label', { className: 'esp-mode' }, el('input', { type: 'radio', name: 'espMode', value: v, checked: !!on }),
      el('span', {}, el('b', { textContent: t }), el('div', { className: 'esp-hint', textContent: d })));
    const off = el('input', { type: 'checkbox', id: 'espOff' });
    const start = el('button', { className: 'primary', id: 'espStart', textContent: T('ESP32 wählen und starten'), disabled: true });
    const step = el('div', { id: 'espStep' }), prog = el('progress', { id: 'espProg', max: 1, value: 0 });
    const res = el('div', { id: 'espResult' });
    const logBox = el('pre', { id: 'espLog' });
    const x = el('button', { className: 'close-x', id: 'espX', title: T('Schließen'), textContent: '×' });
    const body = el('div', { className: 'body' },
      el('p', { className: 'esp-hint', textContent: T('Für ESP32 WROOM. Firmware: FluidNC ') + window.FLUIDNC_FW.version + T('. Sie ist im Programm enthalten, Internet ist nicht nötig.') }),
      el('h3', { textContent: T('1. Was soll geladen werden?') }),
      mode('first', T('Erstinstallation'), T('Löscht den ESP32 vollständig und installiert FluidNC neu.'), true),
      mode('update', T('Firmware aktualisieren'), T('FluidNC ist schon installiert. Konfiguration und WLAN-Einstellungen bleiben erhalten.')),
      mode('config', T('Nur Konfiguration laden'), T('Ersetzt nur die config.yaml auf dem ESP32.')),
      el('h3', { textContent: T('2. Deine Konfiguration (.yaml)') }), file, info,
      el('h3', { textContent: T('3. Sicherheit') }),
      el('label', { className: 'esp-mode' }, off, el('span', { textContent: T('Stromversorgung von Motoren und Heizdraht ist AUS. Der ESP32 hängt nur am USB-Kabel.') })),
      el('p', { className: 'esp-hint', textContent: T('Beim Laden und Neustarten können die Ausgänge des ESP32 kurz schalten.') }),
      step, prog, res,
      el('details', {}, el('summary', { textContent: T('Protokoll') }), logBox));
    bd = el('div', { className: 'modal-backdrop open', id: 'espFlash' }, el('div', { className: 'modal' },
      el('div', { className: 'head' }, el('h2', { textContent: T('FluidNC auf ESP32') }), el('div', { style: 'flex:1' }), x), body,
      el('div', { className: 'foot' }, el('div', { className: 'mrow' }, el('div', { className: 'sp' }), start))));
    document.body.append(bd);

    const cur = () => bd.querySelector('[name=espMode]:checked').value;
    const sync = () => {
      start.disabled = busy || !off.checked || (cur() === 'config' && !yaml);
      if (yaml || info.dataset.err) return;
      info.textContent = cur() === 'first' ? T('Ohne Datei wird nur die Firmware installiert. Die Konfiguration kannst du später laden.')
        : cur() === 'update' ? T('Nicht nötig: Die vorhandene Konfiguration bleibt.') : T('Bitte eine Datei wählen.');
    };
    bd.addEventListener('change', sync);
    file.onchange = async () => {
      yaml = null; delete info.dataset.err; info.className = 'esp-hint';
      const f = file.files[0];
      if (f) {
        const r = checkYaml(new Uint8Array(await f.arrayBuffer()));
        if (r.err) { info.dataset.err = '1'; info.className = 'esp-hint esp-bad'; info.textContent = r.err; }
        else {
          yaml = r.data;
          info.textContent = '✓ ' + f.name + (r.name ? ' · ' + r.name : '') + ' · ' + T('wird als config.yaml gespeichert')
            + (r.miss.length ? '. ⚠ ' + T('Achsen fehlen in der Datei: ') + r.miss.join(', ') : '');
        }
      }
      sync();
    };
    x.onclick = closeWin;

    const ui = {
      step: t => { step.textContent = t; prog.removeAttribute('value'); },
      progress: v => { prog.value = v; },
      log: t => { logBox.textContent = (logBox.textContent + t + '\n').slice(-60000); logBox.scrollTop = logBox.scrollHeight; }
    };
    start.onclick = async () => {
      res.textContent = ''; res.className = '';
      const say = (cls, ...lines) => { res.className = cls; res.replaceChildren(...lines.filter(Boolean).map(l => el('div', { textContent: l }))); };
      if (!('serial' in navigator)) return say('esp-bad', T('Web Serial nicht verfügbar. Bitte Chrome oder Edge verwenden (nicht Firefox/Safari).'));
      const g = window.GrblPanel && GrblPanel.grbl;
      if (g && g.connected) document.getElementById('mConnect').click();     // gibt den Anschluss frei und stellt die Anzeige um
      let port;
      try { port = await navigator.serial.requestPort(); } catch (e) { return say('esp-bad', T('Kein Anschluss gewählt.')); }
      for (let i = 0; g && g.port && i < 30; i++) await sleep(100);          // Trennen abwarten
      busy = true; x.disabled = true; bd.classList.add('busy'); sync();
      bd.querySelectorAll('.body input').forEach(i => { i.disabled = true; });
      logBox.textContent = '';
      try {
        const b = await run(port, cur(), yaml, ui);
        prog.value = 1; step.textContent = '';
        if (window.GrblPanel) GrblPanel.setFirmware('fluidnc', { save: true });
        // Ohne eigene Konfiguration meldet FluidNC deren Fehlen als Fehler: das ist hier normal.
        const noCfg = !yaml && cur() === 'first';
        const bad = noCfg ? [] : b.errors;
        say(bad.length ? 'esp-bad' : 'esp-ok',
          bad.length ? T('FluidNC läuft, meldet aber Fehler in der Konfiguration. Die Maschine bleibt gesperrt, bis sie behoben sind:')
            : T('✓ Fertig. FluidNC ') + b.version + T(' läuft auf dem ESP32.'),
          ...bad.slice(0, 8),
          !bad.length && b.machine && !noCfg ? T('Maschine: ') + b.machine : '',
          ...(noCfg ? [] : b.warnings.slice(0, 5).map(w => '⚠ ' + w)),
          noCfg ? T('Lade als Nächstes deine .yaml-Datei mit „Nur Konfiguration laden“.') : '',
          !bad.length && !noCfg ? T('Schließe dieses Fenster und verbinde im Reiter „Maschine“.') : '');
      } catch (e) {
        prog.value = 0; step.textContent = ''; ui.log(String(e && e.stack || e));
        const m = String(e && e.message || e);
        say('esp-bad', e && (e.name === 'InvalidStateError' || e.name === 'NetworkError')
          ? T('Anschluss lässt sich nicht öffnen. Ist er in einem anderen Programm offen (Candle, UGS, LaserGRBL, Arduino-IDE …) oder ist es ein Bluetooth-Anschluss? Anderes Programm schließen bzw. den USB-Anschluss der Steuerung wählen.') + ' (' + m + ')' : m);
      } finally {
        busy = false; x.disabled = false; bd.classList.remove('busy');
        bd.querySelectorAll('.body input').forEach(i => { i.disabled = false; });
        sync(); res.scrollIntoView({ block: 'nearest' });
      }
    };
    sync();
  }
  function closeWin() { if (!busy && bd) { bd.remove(); bd = null; } }

  function init() {
    const before = document.getElementById('mSettingsBtn');
    if (!before || !window.ESPTOOL || !window.FLUIDNC_FW) return;
    const b = el('button', { id: 'espOpen' });
    label = () => { b.textContent = T('FluidNC auf ESP32 laden …'); };
    label();
    b.onclick = openWin; before.before(b);
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && bd) { e.stopImmediatePropagation(); closeWin(); } }, true);
    window.addEventListener('beforeunload', e => { if (busy) { e.preventDefault(); e.returnValue = ''; } });
  }
  window.EspFlash = { open: openWin, label: () => label() };   // label: nach Sprachwechsel (grbl.js)
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
