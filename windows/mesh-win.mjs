// Программа для ноутбука с Windows: забирает домашние задания из МЭШ
// и отправляет их на сайт (в репозиторий kymorozov/raspisanie).
// Заменяет прежнюю программу для MacBook (mac/).
//
// Запускается Планировщиком заданий Windows в 7:40, 13:10, 17:10 и 19:10,
// а также при входе в систему. Если ноутбук в это время спал или был
// выключен, запуск произойдёт, как только он снова заработает.
//
// Где что лежит (%USERPROFILE%\.raspisanie; не в AppData — у приложений из
// Microsoft Store AppData подменяется, и Планировщик её бы не увидел):
//   config.json — токен МЭШ (программа сама его продлевает) и путь к браузеру
//   browser\    — отдельный профиль Chrome/Edge, в котором один раз выполнен
//                 вход на school.mos.ru; программа открывает его невидимо,
//                 сайт сам обновляет вход, и мы забираем свежий токен
//   mesh.log    — журнал (без токенов и имён)
// Ключ GitHub отдельно не хранится: берётся из Git (Диспетчер учётных данных).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { buildHomework, refreshToken, jwtExp } from './mesh-sync.mjs';

const APP = process.env.RASPISANIE_HOME || path.join(os.homedir(), '.raspisanie');
const CFG = path.join(APP, 'config.json');
const LOG = path.join(APP, 'mesh.log');
const PROFILE = path.join(APP, 'browser');
const GH = {
  api: 'https://api.github.com',
  owner: 'kymorozov', repo: 'raspisanie', branch: 'main',
  file: 'data/homework-mesh.json'
};

// --- журнал: и в консоль, и в файл ---------------------------------------
fs.mkdirSync(APP, { recursive: true });
try { if (fs.statSync(LOG).size > 1e6) fs.renameSync(LOG, LOG + '.old'); } catch {}
const stamp = () => new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
for (const k of ['log', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { const s = a.join(' '); orig(s); try { fs.appendFileSync(LOG, stamp() + '  ' + s + '\n'); } catch {} };
}
const log = msg => console.log(msg);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function notify(text) {
  const ps = "$m=$env:RS_MSG;[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];" +
    "$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);" +
    "$n=$t.GetElementsByTagName('text');[void]$n.Item(0).AppendChild($t.CreateTextNode($env:RS_TITLE));[void]$n.Item(1).AppendChild($t.CreateTextNode($m));" +
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($t))";
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { windowsHide: true, env: { ...process.env, RS_MSG: text, RS_TITLE: 'Расписание: МЭШ' } }, () => {});
}

function readCfg() {
  try { return JSON.parse(fs.readFileSync(CFG, 'utf8')); }
  catch { return {}; }
}
function writeCfg(cfg) { fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2)); }

function hoursLeft(token) {
  const exp = jwtExp(token || '');
  return exp ? (new Date(exp) - Date.now()) / 3600e3 : null;
}

// --- ключ GitHub из Git ----------------------------------------------------
function ghTokenFromGit() {
  return new Promise(resolve => {
    const p = execFile('git', ['credential', 'fill'], {
      timeout: 20000, windowsHide: true,
      env: { ...process.env, GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' }
    }, (err, out) => {
      const m = !err && String(out).match(/^password=(.+)$/m);
      resolve(m ? m[1].trim() : null);
    });
    p.stdin.end('protocol=https\nhost=github.com\n\n');
  });
}

// --- свежий токен из браузера (Chrome DevTools Protocol) ------------------
function cdpConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onmessage = ev => {
      const m = JSON.parse(String(ev.data));
      const p = m.id && pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    };
    const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('браузер не дал подключиться')); }, 15000);
    ws.onerror = () => { clearTimeout(t); reject(new Error('не удалось подключиться к браузеру')); };
    ws.onopen = () => { clearTimeout(t); resolve({
      send(method, params = {}, sessionId) {
        const i = ++id;
        ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
        return new Promise((res, rej) => {
          pending.set(i, { resolve: res, reject: rej });
          setTimeout(() => { if (pending.delete(i)) rej(new Error('браузер не ответил на ' + method)); }, 20000);
        });
      },
      close() { try { ws.close(); } catch {} }
    }); };
  });
}

// Закрыть браузер вместе со всеми его процессами (чтобы профиль не остался занят)
function killTree(pid) {
  return new Promise(r => execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => r()));
}

function browserArgs(headless) {
  return [
    `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-mode', '--disable-features=msEdgeStartupBoost',
    ...(headless ? ['--headless=new', '--remote-debugging-port=0', '--disable-extensions'] : [])
  ];
}

async function browserToken(cfg, before) {
  const exe = cfg.browser;
  if (!exe || !fs.existsSync(exe)) return { ok: false, why: 'браузер не найден — запустите установку ещё раз' };
  if (!fs.existsSync(path.join(PROFILE, 'Local State'))) return { ok: false, why: 'в браузере программы не выполнен вход на school.mos.ru — запустите установку ещё раз' };

  const portFile = path.join(PROFILE, 'DevToolsActivePort');
  fs.rmSync(portFile, { force: true });
  const child = spawn(exe, [...browserArgs(true), 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.on('error', () => { exited = true; });

  let cdp = null;
  try {
    let port = null;
    for (let i = 0; i < 40 && !port && !exited; i++) {
      await sleep(500);
      try { port = fs.readFileSync(portFile, 'utf8').split(/\r?\n/); } catch {}
    }
    if (!port) return { ok: false, why: 'браузер не запустился (возможно, окно профиля программы ещё открыто — закройте его)' };
    cdp = await cdpConnect(`ws://127.0.0.1:${port[0]}${port[1]}`);

    // Без «HeadlessChrome» в подписи — чтобы сайт видел обычный браузер
    const ver = await cdp.send('Browser.getVersion');
    const ua = String(ver.userAgent || '').replace('HeadlessChrome', 'Chrome');
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    if (ua) await cdp.send('Emulation.setUserAgentOverride', { userAgent: ua }, sessionId);
    // Ответа на navigate не ждём: сайт может долго перенаправлять через вход mos.ru
    cdp.send('Page.navigate', { url: 'https://school.mos.ru/diary/schedules/day' }, sessionId).catch(() => {});

    let best = null, bestH = -Infinity, refresh = null, goodSince = 0, lastErr = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await sleep(2000);
      // Сразу после пробуждения ноутбука браузер иногда отвечает не с первого раза —
      // не сдаёмся, пробуем до конца отведённой минуты
      let cookies;
      try { ({ cookies } = await cdp.send('Storage.getCookies')); }
      catch (e) { lastErr = e; continue; }
      if (process.env.RS_DEBUG) {
        let h = '?'; try { h = (await cdp.send('Runtime.evaluate', { expression: 'location.href.split("?")[0]', returnByValue: true }, sessionId)).result.value; } catch {}
        log('отладка: ' + h + ' | ' + cookies.filter(c => /mos\.ru$/.test(c.domain)).map(c => c.name + (c.session ? '*' : '')).join(','));
      }
      for (const c of cookies) {
        if (!/mos\.ru$/.test(c.domain)) continue;
        if (c.name === 'aupd_token') {
          const h = hoursLeft(c.value);
          if (h !== null && h > bestH) { best = c.value; bestH = h; }
        } else if (c.name === 'aupd_refresh_token') refresh = c.value;
      }
      if (best && bestH > 0 && bestH > (before ?? -Infinity) + 0.05) {
        if (!goodSince) goodSince = Date.now();
        else if (Date.now() - goodSince > 4000) break;
      }
    }
    let where = '';
    try {
      const r = await cdp.send('Runtime.evaluate', { expression: 'location.hostname', returnByValue: true }, sessionId);
      where = String(r.result.value || '');
    } catch {}
    try { await cdp.send('Target.closeTarget', { targetId }); } catch {}

    if (best && bestH > 0) return { ok: true, token: best, refresh };
    if (lastErr && !best) return { ok: false, why: 'браузер: ' + lastErr.message };
    if (where && where !== 'school.mos.ru') return { ok: false, why: `вход на school.mos.ru пропал (браузер оказался на ${where}) — запустите установку ещё раз и войдите` };
    return { ok: false, why: 'в браузере нет действующего входа на school.mos.ru' };
  } catch (e) {
    return { ok: false, why: 'браузер: ' + e.message };
  } finally {
    if (cdp) { try { await cdp.send('Browser.close'); } catch {} cdp.close(); }
    for (let i = 0; i < 20 && !exited; i++) await sleep(250);
    if (!exited && child.pid) await killTree(child.pid);
  }
}

// Две попытки: если браузер не ответил, запускаем его заново
async function browserTokenRetry(cfg, before) {
  let r = await browserToken(cfg, before);
  if (!r.ok && /^браузер/.test(r.why)) {
    log('Браузер: ' + r.why + ' — пробую ещё раз');
    await sleep(10000);
    r = await browserToken(cfg, before);
  }
  return r;
}

// --- GitHub ------------------------------------------------------------------
async function gh(method, p, token, body) {
  const url = `${GH.api}/repos/${GH.owner}/${GH.repo}${p}`;
  const r = await fetch(url, {
    method,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'raspisanie-windows',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000)
  });
  if (r.status === 404 && method === 'GET') return null;
  if (!r.ok) {
    const e = new Error(r.status === 401 ? 'ключ GitHub не подходит или истёк (войдите в GitHub через Git заново)'
      : (r.status === 403 || r.status === 404) ? 'у ключа GitHub нет права записи в raspisanie'
      : 'GitHub ответил ' + r.status);
    e.status = r.status;
    throw e;
  }
  return r.status === 204 ? null : r.json();
}

// Коммитим, только если что-то поменялось или прошлое обновление старше
// 11 часов (чтобы сайт видел, что всё живо).
function worthPushing(prev, next) {
  if (!prev) return true;
  const strip = o => JSON.stringify({ s: { ...o.status, lastGood: undefined, source: undefined }, i: o.items });
  if (strip(prev) !== strip(next)) return true;
  const age = Date.now() - new Date(prev.updatedAt || 0).getTime();
  return age > 11 * 3600e3;
}

async function main() {
  const cfg = readCfg();
  const ghToken = cfg.ghToken || await ghTokenFromGit();
  if (!ghToken) {
    log('Нет ключа GitHub: Git на этом ноутбуке не вошёл в GitHub');
    notify('Нет входа в GitHub. Сделайте git push в любом проекте, чтобы войти.');
    process.exitCode = 1;
    return;
  }

  // 0. Свежий токен из браузера, если текущий скоро истечёт
  const forceFile = path.join(APP, 'force-browser');
  const force = fs.existsSync(forceFile);
  if (force) fs.rmSync(forceFile, { force: true });
  const before = hoursLeft(cfg.meshToken);
  if (force || before === null || before < 14) {
    const r = await browserTokenRetry(cfg, before);
    const got = r.ok ? hoursLeft(r.token) : null;
    if (r.ok && r.refresh) cfg.meshRefresh = r.refresh;
    if (r.ok && got !== null && got > 0 && (before === null || got > before + 0.05)) {
      cfg.previousToken = cfg.meshToken;
      cfg.meshToken = r.token;
      cfg.refreshedAt = new Date().toISOString();
      writeCfg(cfg);
      log(`Токен продлён через браузер: действует ещё ${got.toFixed(1)} ч`);
    } else if (r.ok) {
      writeCfg(cfg);
      log(`Браузер: токен тот же (осталось ${got !== null ? got.toFixed(1) : '?'} ч)`);
    } else {
      log('Браузер: ' + r.why);
    }
  }

  // 1. Продлеваем токен запросом к МЭШ (запасной путь)
  const left = hoursLeft(cfg.meshToken);
  if ((left !== null && left > 0) || cfg.meshRefresh) {
    const r = await refreshToken(cfg.meshToken, cfg.meshRefresh);
    const newLeft = r.ok ? hoursLeft(r.token) : null;
    if (r.ok && (newLeft === null || left === null || newLeft > left)) {
      cfg.previousToken = cfg.meshToken;
      cfg.meshToken = r.token;
      if (r.refresh) cfg.meshRefresh = r.refresh;
      cfg.refreshedAt = new Date().toISOString();
      writeCfg(cfg);
      log(`Токен продлён: действует ещё ${newLeft ? newLeft.toFixed(1) : '?'} ч`);
    } else if (left === null || left < 14) {
      log(`Продлить токен запросом не удалось (${r.ok ? 'новый токен не дольше старого' : r.why}); осталось ${left !== null ? left.toFixed(1) : '?'} ч`);
    }
  } else if (left !== null) {
    log('Токен МЭШ уже истёк');
  }

  // 2. Прошлые данные с сайта
  const cur = await gh('GET', `/contents/${GH.file}?ref=${GH.branch}`, ghToken);
  let prev = { items: [] };
  if (cur && cur.content) { try { prev = JSON.parse(Buffer.from(cur.content, 'base64').toString('utf8')); } catch {} }

  // 3. Выгрузка из МЭШ; если продлённый токен не принят — пробуем прежний
  const opts = { profileId: cfg.profileId, sasha: cfg.sasha, vanya: cfg.vanya, prev };
  let out = await buildHomework({ token: cfg.meshToken || '', ...opts });
  if (!out.status.ok && out.status.error === 'token_expired' && cfg.previousToken && hoursLeft(cfg.previousToken) > 0) {
    log('Продлённый токен не принят, возвращаюсь к прежнему');
    out = await buildHomework({ token: cfg.previousToken, ...opts });
    if (out.status.ok) { cfg.meshToken = cfg.previousToken; delete cfg.previousToken; writeCfg(cfg); }
  }
  out.status.source = 'windows';
  if (out.status.error === 'not_configured') {
    log('Токена МЭШ нет — на сайт не отправляю. Запустите установку с -Login и войдите на school.mos.ru');
    notify('Нет входа в МЭШ. Запустите установку ещё раз и войдите на school.mos.ru.');
    process.exitCode = 1;
    return;
  }

  // 4. Отправляем на сайт
  if (worthPushing(prev, out)) {
    const body = {
      message: out.status.ok ? `МЭШ: домашние задания (${out.items.length})` : `МЭШ: ошибка — ${out.status.error}`,
      content: Buffer.from(JSON.stringify(out, null, 2) + '\n').toString('base64'),
      branch: GH.branch
    };
    if (cur && cur.sha) body.sha = cur.sha;
    await gh('PUT', `/contents/${GH.file}`, ghToken, body);
    log(`Отправлено на сайт: ${out.status.ok ? 'заданий ' + out.items.length : 'статус ' + out.status.error}`);
  } else {
    log('Изменений нет — на сайт не отправляю');
  }

  // 5. Предупреждения
  const finalLeft = hoursLeft(cfg.meshToken);
  if (!out.status.ok && out.status.error === 'token_expired') {
    notify('Вход в МЭШ пропал. Запустите установку ещё раз и войдите на school.mos.ru в открывшемся окне.');
  } else if (!out.status.ok && out.status.error === 'network') {
    notify('Нет связи с МЭШ — попробую в следующий раз.');
  } else if (finalLeft !== null && finalLeft < 6) {
    notify(`Токен МЭШ истекает через ${Math.max(0, finalLeft).toFixed(0)} ч, продлить не получилось.`);
  }
}

// Сторож: если программа где-то зависла, записываем это в журнал и выходим сами
// (иначе через 10 минут её молча закроет Планировщик и в журнале ничего не останется).
// Считаем только время, пока ноутбук не спит: в ждущем режиме Windows может
// запустить программу и тут же уснуть, заморозив её на несколько часов.
{
  let awake = 0, last = Date.now(), slept = false;
  setInterval(() => {
    const now = Date.now(), d = now - last;
    last = now;
    if (d > 60e3) { slept = true; return; }   // был сон — это время не считаем
    awake += d;
    if (awake > 7 * 60e3) {
      log('Сбой: программа зависла и остановлена сторожем через 7 минут' + (slept ? ' (ноутбук засыпал во время работы)' : ''));
      process.exit(1);
    }
  }, 5000).unref();
}

main().catch(e => {
  log('Сбой: ' + e.message);
  notify('Не получилось обновить задания: ' + e.message);
  process.exitCode = 1;
});
