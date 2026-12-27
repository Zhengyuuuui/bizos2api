'use strict';
/**
 * BizOS 本地 CLI socket 客户端。
 *
 * 协议（逆向自 app.asar 内 packages/bizos-cli/cli.cjs，Confirmed）：
 *   - 传输：unix domain socket，macOS 路径
 *       ~/Library/Application Support/BizOS Workbench/cli/bizos.sock
 *     Windows: %APPDATA%\BizOS Workbench\cli\endpoint.json (schema bizos.cli-endpoint.v1)
 *     可用环境变量 BIZOS_CLI_SOCKET 覆盖。
 *   - 帧：NDJSON，一行一个 JSON 对象，'\n' 分隔。
 *   - 请求：{ command, ...params }
 *     command ∈ status | models | sessions | exec | resume | show | stop
 *   - 响应：若干 { type: ... } 事件行，最后一行 { type: 'result' } 或 { type: 'error' }。
 *     事件类型：session / delta / model-start / model-progress ...
 *     result 行：{ type:'result', status, text, modelId, sessionId, conversationId, ... }
 */

const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DISCOVERY_FILE = 'endpoint.json';
const DISCOVERY_SCHEMA = 'bizos.cli-endpoint.v1';
const PIPE_RE = /^\\\\\.\\pipe\\bizos-cli-[a-f0-9]{32}$/;

function cliDirectory(env = process.env, platform = process.platform, home = os.homedir()) {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'BizOS Workbench', 'cli');
  }
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'BizOS Workbench', 'cli');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'BizOS Workbench', 'cli');
}

function readDiscovery(file, files = fs) {
  let st;
  try {
    st = files.lstatSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw Object.assign(new Error('BizOS 桌面端未运行或 CLI 服务不可用'), { code: 'CLI_NOT_RUNNING' });
    }
    throw err;
  }
  if (!st.isFile() || st.size > 0x1000) {
    throw Object.assign(new Error('BizOS CLI 连接信息不是普通文件，已拒绝连接'), { code: 'CLI_DISCOVERY_INVALID' });
  }
  let parsed = null;
  try {
    parsed = JSON.parse(files.readFileSync(file, 'utf8'));
  } catch { /* parsed stays null */ }
  if (parsed?.schema !== DISCOVERY_SCHEMA || typeof parsed.pipe !== 'string' || !PIPE_RE.test(parsed.pipe)) {
    throw Object.assign(new Error('BizOS CLI 连接信息无效，已拒绝连接'), { code: 'CLI_DISCOVERY_INVALID' });
  }
  return parsed;
}

function socketPath(env = process.env, platform = process.platform, home = os.homedir(), files = fs) {
  if (env.BIZOS_CLI_SOCKET) return env.BIZOS_CLI_SOCKET;
  const dir = cliDirectory(env, platform, home);
  return platform === 'win32'
    ? readDiscovery(path.join(dir, DISCOVERY_FILE), files).pipe
    : path.join(dir, 'bizos.sock');
}

/**
 * 发一条 NDJSON 请求，收齐事件后返回 { result, events }。
 * @param {object} request 形如 { command:'exec', text:'...', modelId:'...' }
 * @param {{socket?: string, onEvent?: (e:object)=>void, timeoutMs?: number}} [opts]
 */
function requestServer(request, opts = {}) {
  const { onEvent = () => {}, timeoutMs = 0 } = opts;
  return new Promise((resolve, reject) => {
    let sockPath;
    try {
      sockPath = opts.socket ?? socketPath();
    } catch (err) {
      reject(err);
      return;
    }

    const events = [];
    let buffer = '';
    let settled = false;
    let timer = null;

    const conn = net.connect(sockPath);
    conn.setEncoding('utf8');

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      conn.destroy();
      reject(err);
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      conn.end();
      resolve(value);
    };

    conn.on('connect', () => conn.write(JSON.stringify(request) + '\n'));

    conn.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > 0x40 * 0x400 * 0x400) {
        fail(new Error('CLI 响应过大'));
        return;
      }
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          fail(new Error('CLI 响应格式无效'));
          return;
        }
        events.push(evt);
        onEvent(evt);
        if (evt.type === 'error') {
          const err = new Error(evt.message || 'BizOS CLI 失败');
          err.code = evt.code;
          fail(err);
          return;
        }
        if (evt.type === 'result') {
          done({ result: evt, events });
          return;
        }
      }
    });

    conn.on('error', (err) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
        fail(Object.assign(new Error('BizOS 桌面端未运行或 CLI 服务不可用'), { code: 'CLI_NOT_RUNNING' }));
        return;
      }
      fail(err);
    });

    conn.on('end', () => {
      if (!settled) fail(new Error('CLI 连接在任务完成前中断；可用 sessions/show 检查任务状态'));
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => fail(new Error('CLI 请求超时')), timeoutMs);
      timer.unref?.();
    }
  });
}

module.exports = { requestServer, socketPath, cliDirectory, readDiscovery, DISCOVERY_FILE, DISCOVERY_SCHEMA };
