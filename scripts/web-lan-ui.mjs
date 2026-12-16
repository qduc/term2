import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import QRCode from 'qrcode';

// This document has to work before the browser is allowed to fetch any app assets.
export function pairingPage(res, noTls, revoked) {
  const nonce = randomBytes(16).toString('base64');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'`,
    'Referrer-Policy': 'no-referrer',
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to Term2</title>
  <style nonce="${nonce}">
    :root {color-scheme:light dark;font:100%/1.5 system-ui,sans-serif}
    body {margin:0;display:grid;place-items:center;min-height:100svh}
    main {text-align:center;width:min(22rem,90vw);padding-block:2rem}
    strong {font: bold 1.25rem monospace;letter-spacing:-.05em}
    h1 {font-size:1.5rem;margin:2rem 0 .5rem;letter-spacing:-.035em}
    p {margin:.5rem 0;color:color-mix(in srgb,CanvasText 75%,Canvas)}
    input,button {box-sizing:border-box;border-radius:.75rem;width:100%;padding:.8rem;font:inherit}
    input {font: 600 clamp(1.3rem,7vw,2rem) monospace;text-align:center;letter-spacing:.6em;text-indent:.6em;margin:1rem 0 .75rem;border:1px solid GrayText;background:Canvas}
    button {border:0;font-weight:600;background:CanvasText;color:Canvas;cursor:pointer}
    [role=alert] {min-height:1.5em;font-weight:500}
  </style><main><strong>term2</strong><h1>${revoked ? 'Pair this device again' : 'Connect your device'}</h1>
  ${revoked ? '<p>This browser is no longer paired.</p>' : ''}
  <p>Enter the six-digit code from your terminal or local device settings.</p>
  ${noTls ? '<p><b>Unencrypted connection.</b> Others on this network could read or change your traffic.</p>' : ''}
  <form><input aria-label="Pairing code" autofocus required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" placeholder="······">
  <button>Connect</button></form><p role="alert"></p><small>Only pair a trusted device. This browser will have owner access for 30 days.</small></main>
  <script nonce="${nonce}">
    const form=document.querySelector('form'), input=document.querySelector('input'), button=document.querySelector('button');
    form.onsubmit=async event=>{
      event.preventDefault();
      if(input.disabled)return;
      input.disabled=button.disabled=true;button.textContent='Connecting…';
      const result=await fetch('/pair',{method:'POST',body:input.value,signal:AbortSignal.timeout(10000)}).catch(()=>null);
      if(result?.ok) { location.replace('/');return; }
      document.querySelector('[role=alert]').textContent=result?await result.text():'Connection failed. Try again.';
      input.disabled=button.disabled=false;button.textContent='Connect';input.select();
    };
    input.oninput=()=>{
      input.value=input.value.replace(/[^0-9]/g,'').slice(0,6);
      if(input.value.length===6) form.requestSubmit();
    };
    if(/^#\\d{6}$/.test(location.hash)) {
      input.value=location.hash.slice(1);history.replaceState(null,'','/');form.requestSubmit();
    }
  </script></html>`);
}

export function dashboard({ local, origin, version, auth, verbose, stop, fingerprint }) {
  const { stdin, stdout } = process;
  const interactive = stdin.isTTY && stdout.isTTY && !verbose && process.env.TERM !== 'dumb';
  const header = [`term2 web  v${version}    ● Running`, `Local: ${local}`, `LAN: ${origin}`];
  if (auth) header.push('Access: paired browsers only');
  if (!auth) header.push('WARNING: --no-auth gives anyone who can connect owner access.');
  if (!fingerprint) header.push('WARNING: --no-tls exposes traffic, pairing codes and cookies.');
  else header.push(`Verify SHA-256: ${fingerprint}`);
  let qr = '',
    lastCode,
    help = false,
    notice = '',
    input = '',
    details = false,
    scan = false;
  function lines() {
    const devices = auth?.list() ?? [];
    return [
      `${devices.length} paired browser(s) · ${devices.filter((d) => d.online).length} online`,
      ...devices.map(
        (d) =>
          `${d.online ? '●' : '○'} ${d.name || d.client}  ${d.address}  ${
            d.online ? 'online' : d.lastSeen ? new Date(d.lastSeen).toLocaleString() : 'offline'
          }${details || !interactive ? `\n  ${d.id}  expires ${new Date(d.until).toISOString()}` : ''}`,
      ),
    ];
  }
  function render() {
    const active = auth?.active();
    if (auth && !active) scan = false;
    const height = stdout.rows || 24;
    const width = stdout.columns || 80;
    const image = qr.trimEnd().split('\n');
    const fits = image.length + 4 <= height && width >= 40;
    if (scan && fits) {
      stdout.write('\x1b[H\x1b[J' + qr + '\r\n[s] Back   [q] Quit');
      return;
    }
    const rows = [...header];
    if (fingerprint && width <= rows.at(-1).length) {
      rows.pop();
      const n = Math.max(3, Math.floor((width - 1) / 3) * 3);
      rows.push('Verify SHA-256:');
      for (let i = 0; i < fingerprint.length; i += n) rows.push(fingerprint.slice(i, i + n));
    }
    rows.push('');
    if (!auth || active) {
      if (!details && fits && image.length + rows.length + 9 <= height) rows.push(...image);
      else rows.push(fits ? '[s] Show QR code' : 'Enlarge terminal to show QR code');
      if (active) {
        const left = Math.ceil((active.expires - Date.now()) / 1000);
        rows.push(
          `Pairing code: ${active.code}    expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`,
        );
      }
    } else rows.push('No active code. Press p to pair.');
    if (auth) rows.push('', ...lines());
    if (help) {
      rows.push('Use Settings → Devices on localhost to manage access.');
      if (auth) rows.push('Type revoke <id> then Enter to disconnect one browser.');
    }
    rows.push('', notice, auth ? '[p] Pair   [d] Devices   [?] Help   [q] Quit' : '[?] Help   [q] Quit', input);
    const all = rows.join('\n').split('\n');
    if (all.length > height)
      all.splice(Math.max(4, height - 5), all.length - height + 1, '… More in Settings → Devices');
    const frame = all.map((line) => {
      if (line.startsWith('\x1b[')) return line;
      const visible = line.slice(0, width - 1);
      return /^(term2 web|Pairing code:|WARNING:)/.test(line) ? `\x1b[1m${visible}\x1b[0m` : visible;
    });
    stdout.write('\x1b[H' + frame.join('\x1b[K\r\n') + '\x1b[J');
  }
  async function update(message) {
    if (message) {
      notice = message;
      if (!interactive) console.log(message);
    }
    const active = auth?.active();
    if (!auth || (active && active.code !== lastCode)) {
      lastCode = active?.code;
      const url = active ? `${origin}/#${active.code}` : origin;
      qr = await QRCode.toString(url, { type: 'terminal', small: true });
      if (!interactive) {
        console.log(qr);
        if (active)
          console.log(`Pairing code: ${active.code} (single use, 5 minutes). Commands: pair, devices, revoke <id>`);
      }
    }
    if (interactive) render();
  }
  function command(line) {
    if (line === 'pair' || line === 'p') {
      scan = false;
      details = false;
      notice = '';
      auth?.issue();
    }
    if (line === 'devices' || line === 'd') {
      scan = false;
      if (interactive) details = !details;
      else console.log(lines().join('\n'));
    }
    if (line.startsWith('revoke ') && !auth?.revoke(line.slice(7).trim())) {
      notice = 'Unknown device ID';
      if (!interactive) console.error(notice);
    }
    if (line === '?') {
      scan = false;
      help = !help;
    }
    if (line === 's') scan = !scan;
    if (line === 'q') stop(0);
  }
  function key(chunk) {
    const text = chunk.toString();
    if (text.includes('\x03') || text.includes('\x04')) return stop(0);
    if (!input && ['p', 'd', '?', 'q', 's'].includes(text)) command(text);
    else if (text === '\x7f') input = input.slice(0, -1);
    else if (text === '\x1b') input = '';
    else {
      for (const char of text) {
        if (char === '\r' || char === '\n') {
          command(input);
          input = '';
        } else if (/^[a-z0-9 ]$/.test(char) && input.length < 40) input += char;
      }
    }
    render();
  }
  if (!interactive) {
    console.log(header.join('\n'));
    const commands = createInterface({ input: stdin, terminal: false });
    commands.on('line', command);
    return { update, close: () => commands.close() };
  }
  stdout.write('\x1b[?1049h\x1b[?25l');
  stdin.setRawMode(true);
  stdin.on('data', key);
  const timer = setInterval(render, 1000);
  return {
    update,
    close() {
      clearInterval(timer);
      stdin.off('data', key);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\x1b[?25h\x1b[?1049l');
    },
  };
}
