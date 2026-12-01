import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const ESC = '\x1b';
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
const DA1 = /^\x1b\[\?[\d;]{0,64}c/;
const DA1_PREFIX = /^\x1b\[\?[\d;]{0,64}$/;
// The short reply may advertise capabilities: ?:states=...:kinds=...
const STATUS = /^\x1b\]7501;\?(?::[ -~]{0,256})?(?:\x07|\x1b\\)/;
const STATUS_PREFIX = /^\x1b\]7501;\?(?::[ -~]{0,256})?\x1b?$/;
const OSC11_REPLY = /^\x1b\]11;rgba?:[\da-f]{1,4}(?:\/[\da-f]{1,4}){2,3}(?:\x07|\x1b\\)/i;
const OSC11_REPLY_PREFIX = /^\x1b\]11;rgba?:[\da-f]{0,4}(?:\/[\da-f]{0,4}){0,3}\x1b?$/i;

/** Keep probe protocol bytes out of Ink's key parser, including replies after the detection deadline. */
export function createProbeInput(stdin: NodeJS.ReadStream, background: boolean) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let pasteTail: string | undefined;
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;

  const ambiguous = [PASTE_START, `${ESC}[?`, `${ESC}]7501;?`, ...(background ? [`${ESC}]11;rgb`] : [])];
  const input = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      clearTimeout(escapeTimer);
      let data = pending + decoder.write(chunk);
      pending = '';
      let output = '';
      while (data) {
        if (pasteTail !== undefined) {
          const scan = pasteTail + data;
          const end = scan.indexOf(PASTE_END);
          if (end === -1) {
            pasteTail = scan.slice(1 - PASTE_END.length);
            output += data;
            break;
          }
          const consumed = end + PASTE_END.length - pasteTail.length;
          pasteTail = undefined;
          output += data.slice(0, consumed);
          data = data.slice(consumed);
          continue;
        }
        const escape = data.indexOf(ESC);
        if (escape !== 0) {
          output += escape === -1 ? data : data.slice(0, escape);
          data = escape === -1 ? '' : data.slice(escape);
          continue;
        }
        if (data.startsWith(PASTE_START)) {
          pasteTail = '';
          output += PASTE_START;
          data = data.slice(PASTE_START.length);
          continue;
        }
        const reply = DA1.exec(data) ?? STATUS.exec(data) ?? (background ? OSC11_REPLY.exec(data) : null);
        if (reply) {
          data = data.slice(reply[0].length);
          continue;
        }
        if (DA1_PREFIX.test(data) || STATUS_PREFIX.test(data) || (background && OSC11_REPLY_PREFIX.test(data))) {
          pending = data;
          break;
        }
        if (ambiguous.some((prefix) => prefix.startsWith(data))) {
          pending = data;
          // A bare Escape (or an Alt key) must still reach Ink promptly. A
          // recognizable reply prefix can wait for its bounded continuation.
          escapeTimer = setTimeout(() => {
            if (pending) input.push(pending);
            pending = '';
          }, 20);
          escapeTimer.unref();
          break;
        }
        output += ESC;
        data = data.slice(1);
      }
      done(null, output || undefined);
    },
    destroy(error, done) {
      clearTimeout(escapeTimer);
      done(error);
    },
  });

  // Ink needs a readable stream with these TTY controls; the underlying stdin
  // remains the sole owner of the device and its raw mode.
  const inkInput = Object.assign(input, {
    isTTY: stdin.isTTY,
    setRawMode: (enabled: boolean) => stdin.setRawMode(enabled),
    ref: () => stdin.ref(),
    unref: () => stdin.unref(),
  }) as unknown as NodeJS.ReadStream;
  return {
    capture(chunk: Buffer | string) {
      input.write(chunk);
    },
    attach() {
      stdin.pipe(input);
      return inkInput;
    },
    close() {
      stdin.unpipe(input);
      input.destroy();
    },
  };
}
