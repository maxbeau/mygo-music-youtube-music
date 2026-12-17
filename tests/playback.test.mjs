import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const code = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const audioURL = 'https://rr1.googlevideo.com/videoplayback?fixture';
const vod = {
  playabilityStatus: { status: 'OK' },
  streamingData: { adaptiveFormats: [{ mimeType: 'audio/webm', bitrate: 128000, url: audioURL }] },
};
const normalTime = "Duration: 00:04:19.20, start: 0.000000, bitrate: 136 kb/s";

async function plugin({ player = vod, timings = [normalTime], fallback, language = 'en' } = {}) {
  const logs = [];
  const spawns = [];
  const killed = [];
  const translations = JSON.parse(await readFile(new URL('../locales/zh-CN.json', import.meta.url), 'utf8'));
  let at = 0;
  const host = {
    secrets: { get: () => null },
    storage: { get: () => null },
    language: () => language,
    t: key => language === 'zh-CN' ? (translations[key] || key) : key,
    proxy: () => '',
    spawn: (program, args) => {
      const name = program.split('/').at(-1);
      spawns.push({ name, args });
      const serving = args.includes('-i');
      const lines = args.includes('-h') ? ['-request_size'] :
        name === 'yt-dlp' && args.includes('--print') ? [JSON.stringify(fallback)] : [];
      const timing = serving ? timings[at++] : null;
      // stderr arrives in two pieces before the localhost audio is ready.
      let reads = 0;
      let stop;
      return {
        write() {},
        closeStdin() {},
        async readLine() { return lines.shift() ?? null; },
        wait: () => serving ? new Promise(resolve => { stop = resolve; }) :
          Promise.resolve((name === 'yt-dlp' && !fallback) || name === 'deno' ? 1 : 0),
        kill() { killed.push(name); stop?.(0); },
        errorOutput: () => !serving ? '' : "Input #0, mov,mp4,m4a, from 'fixture':\n" +
          (++reads > 1 ? '  ' + timing : ''),
      };
    },
  };
  const context = vm.createContext({
    host, URL, URLSearchParams, TextEncoder,
    // Keep polling deterministic and don't create real ten-minute timers.
    setTimeout: (fn, delay) => { if (delay < 500) queueMicrotask(fn); return 1; },
    clearTimeout() {},
    console: { warn: text => logs.push(text) },
    fetch: async url => ({ ok: true, status: 200, json: async () => url.includes('visitor_id')
      ? { responseContext: { visitorData: 'fixture' } } : player }),
  });
  const mod = new vm.SourceTextModule(code, { context });
  await mod.link(() => { throw new Error('unexpected import'); });
  await mod.evaluate();
  return { stream: () => mod.namespace.stream({ id: 'song', quality: 'high' }), spawns, killed };
}

test('active broadcasts are declined before spawning FFmpeg, with a Chinese explanation', async () => {
  const p = await plugin({ language: 'zh-CN', player: { ...vod, videoDetails: { isLive: true } } });
  await assert.rejects(p.stream(), e => e.code === 'unsupported' && e.message === '请到 YouTube 收听此直播');
  assert.equal(p.spawns.length, 0);
});

test('an unlabelled five-second DASH fragment is killed before a playback URL is returned', async () => {
  const p = await plugin({ timings: ['Duration: 4518:24:17.95, start: 16266252.933515, bitrate: N/A'] });
  await assert.rejects(p.stream(), e => e.code === 'unsupported');
  assert.deepEqual(p.killed, ['ffmpeg']);
  assert.equal(p.spawns.filter(s => s.args.includes('-i')).length, 1);
});

test('regular songs fill missing duration and archived broadcasts still play', async () => {
  const ordinary = await plugin();
  assert.equal((await ordinary.stream()).duration, 259200);
  const archived = await plugin({ player: { ...vod,
    videoDetails: { isLiveContent: true, lengthSeconds: '260' },
    microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: false, endTimestamp: 'past' } } },
  } });
  assert.equal((await archived.stream()).duration, 260000);
  assert.equal(archived.killed.length, 0);
});

test('a real five-second file is not mistaken for a live fragment', async () => {
  const p = await plugin({ player: { ...vod, videoDetails: { lengthSeconds: '5' } },
    timings: ['Duration: 00:00:05.00, start: 0.000000, bitrate: 128 kb/s'] });
  assert.equal((await p.stream()).duration, 5000);
});

test('a short response for a known song falls back without serving the short audio', async () => {
  const p = await plugin({
    player: { ...vod, videoDetails: { lengthSeconds: '260' } },
    timings: ['Duration: 00:00:05.00, start: 0.000000, bitrate: 128 kb/s', normalTime],
    fallback: { url: audioURL, live_status: 'not_live', duration: 259.2 },
  });
  assert.equal((await p.stream()).duration, 259200);
  assert.deepEqual(p.killed, ['ffmpeg']);
  assert.equal(p.spawns.filter(s => s.args.includes('-i')).length, 2);
});

test('a fallback which identifies the item as currently live is not passed to FFmpeg', async () => {
  const p = await plugin({
    player: { playabilityStatus: { status: 'OK' } },
    fallback: { url: audioURL, live_status: 'is_live' },
  });
  await assert.rejects(p.stream(), e => e.code === 'unsupported');
  assert.equal(p.spawns.filter(s => s.args.includes('-i')).length, 0);
});
