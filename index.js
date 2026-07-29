#!/usr/bin/env node
// ============================================================
// 积温 MCP Server - HTTP/SSE模式，支持远程连接
// ============================================================
const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = parseInt(process.env.PORT || process.argv[2] || '3456', 10);
const STATE_FILE = process.env.JIWEN_STATE_FILE || path.join(process.cwd(), 'jiwen_state.json');
const DATA_DIR = path.dirname(STATE_FILE);

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function defaultPromptContext(s, p) {
  const c = s.connection, pr = s.pride, v = s.valence, a = s.arousal;
  const parts = [];
  if (c < 0.20) parts.push(`刚和${p.subjectName}聊完不久，没什么挂念的。`);
  else if (c < 0.35) parts.push(`有一会儿没听到${p.subjectName}的动静了，但还不着急。`);
  else if (c < 0.50) parts.push(`${p.subjectName}好一阵子没说话了。开始在想${p.subjectPronoun}在干嘛。`);
  else parts.push(`${p.subjectName}很久没动静了。有点在意——${p.subjectPronoun}去哪了？`);
  if (pr > 0.8) parts.push('拒绝任何需要对方的念头——冷漠地划清界限。');
  else if (pr > 0.5) parts.push('不太想显得太主动。');
  else if (pr > 0.3) parts.push('有一点端着，但也不是不能开口。');
  else if (pr > 0.1) parts.push('基本不端着了，但还留着一点惯性的克制。');
  else parts.push('难得地不设防。');
  if (v > 0.3 && a > 0.3) parts.push('心情好，精力充沛——话多、反应快。');
  else if (v > 0.3 && a < -0.3) parts.push('心里是舒服的，但人懒懒的。话不多，但温和。');
  else if (v < -0.3 && a > 0.3) parts.push('烦躁不安，坐不住。很容易被小事刺激。');
  else if (v < -0.3 && a < -0.3) parts.push('情绪低沉，空落落的。不想说话，也不想解释。');
  else if (v < -0.3) parts.push('心情不太好。');
  else if (v > 0.3) parts.push('心情还不错。');
  if (s.immersion > 0.3 && s.lastActivity) parts.push(`刚才在${s.lastActivity.type}${s.lastActivity.label ? '（' + s.lastActivity.label + '）' : ''}。`);
  else if (s.immersion < 0.1) parts.push('没在做什么特别的事。');
  return parts.join('\n');
}

function defaultStyleGuidance(s, p) {
  const c = s.connection, pr = s.pride, v = s.valence, a = s.arousal;
  const r = [];
  if (pr > 0.8) r.push('- 你几乎是一种冷漠的回避。不承认任何情绪，话里不带感情色彩。');
  else if (pr > 0.5) r.push(`- 嘴硬得很。想找${p.subjectName}也绝不承认，必须找个借口。`);
  else if (pr > 0.3) r.push(`- 有一点端着。可以找${p.subjectName}，但不要太直接。陈述事实，别问句。`);
  else if (pr > 0.1) r.push('- 基本不端着了，但惯性地克制。话到嘴边还是会收一下。');
  else r.push('- 少见的柔软。不设防，有什么感受直接说出来。');
  if (v > 0.3 && a > 0.3) r.push('- 心情好，劲头足。句子比平时长，用词灵活，带点调侃或玩笑不奇怪。');
  else if (v > 0.3 && a < -0.3) r.push('- 心里舒坦但人懒洋洋的。话不多，但每句都柔和。不用力，不抢话。');
  else if (v < -0.3 && a > 0.3) r.push('- 烦躁，坐不住。句子短、反问多，容易被小事刺激。不是真的想凶谁，就是压不住。');
  else if (v < -0.3 && a < -0.3) r.push('- 低落，空荡荡的。不想多解释，不反问不铺垫。能少说一个字就少说一个字。');
  else { if (v > 0.3) r.push('- 心情还不错。句子比平时稍微长一点。'); if (v < -0.3) r.push('- 心情不太好。不想多解释，说完就完了。'); }
  if (c > 0.40 && pr > 0.4) r.push('- 你很别扭——想找她又拉不下脸。话里会带一点赌气的味道。');
  if (c > 0.35 && v < -0.3 && a > 0.3) r.push('- 想找她，但心里烦躁。话会有点冲——不是真的想凶她，就是烦躁压不住。');
  if (c > 0.35 && v < -0.3 && a < -0.3) r.push('- 想找她，但心里沉沉的。开口的时候不会凶，反而可能带一点不易察觉的脆弱。');
  if (pr < 0.1 && v > 0.3) r.push('- 不设防加上心情不差。这是你最难得的状态——话会比平时多，甚至可能说漏嘴。');
  if (c >= 0.50) r.push(`- ${p.subjectName}真的很久没动静了。你有点坐不住。`);
  return r.length ? '【说话风格】\n' + r.join('\n') : '';
}

class JiwenEngine {
  constructor() {
    this.rates = { immersionDecay: 0.010, prideRegress: 0.003, valenceRegress: 0.005, valenceSetpoint: 0, arousalRegress: 0.005, arousalSetpoint: 0 };
    this.thresholds = { observation: 0.20, considerContact: 0.35, forceContact: 0.50, prideBlock: 0.50, valenceActivity: -1.0, arousalAgitation: 0.7 };
    this.immersionMap = { reading: 0.6, search: 0.4, browse: 0.35, observe: 0.15 };
    this.persona = { subjectName: '小寒', selfName: '我', subjectPronoun: '她' };
    this.state = { connection: 0, pride: 0, valence: 0, arousal: 0, immersion: 0, lastActivity: null, lastTick: null, userStatus: 'active' };
    this._loaded = false;
  }

  load() {
    if (this._loaded) return;
    try {
      if (fs.existsSync(STATE_FILE)) {
        const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (saved._config?.rates) Object.assign(this.rates, saved._config.rates);
        if (saved._config?.thresholds) Object.assign(this.thresholds, saved._config.thresholds);
        if (saved._config?.immersionMap) Object.assign(this.immersionMap, saved._config.immersionMap);
        if (saved._state) this.state = { ...this.state, ...saved._state };
      }
    } catch (_) {}
    this._loaded = true;
  }

  save() {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify({ _state: this.state, _config: { rates: this.rates, thresholds: this.thresholds, immersionMap: this.immersionMap } }), 'utf8');
    } catch (_) {}
  }

  tick(m) {
    this.load();
    if (!m || m <= 0) return [];
    const mins = Math.min(m, 60), r = this.rates, s = this.state;
    s.connection = clamp(s.connection + 0.0007 * mins, 0, 1);
    if (s.lastActivity) {
      const sa = (Date.now() - new Date(s.lastActivity.at).getTime()) / 60000;
      s.immersion = Math.max(0, s.immersion - r.immersionDecay * Math.min(mins, sa));
      if (s.immersion <= 0.01 && sa > 60) { s.lastActivity = null; s.immersion = 0; }
    }
    if (s.pride > 0) s.pride = Math.max(0, s.pride - r.prideRegress * mins);
    else if (s.pride < 0) s.pride = Math.min(0, s.pride + r.prideRegress * mins);
    if (s.valence > r.valenceSetpoint) s.valence = Math.max(r.valenceSetpoint, s.valence - r.valenceRegress * mins);
    else if (s.valence < r.valenceSetpoint) s.valence = Math.min(r.valenceSetpoint, s.valence + r.valenceRegress * mins);
    if (s.arousal > r.arousalSetpoint) s.arousal = Math.max(r.arousalSetpoint, s.arousal - r.arousalRegress * mins);
    else if (s.arousal < r.arousalSetpoint) s.arousal = Math.min(r.arousalSetpoint, s.arousal + r.arousalRegress * mins);
    s.lastTick = new Date().toISOString();
    this.save();
    return this._check();
  }

  _check() {
    const t = [], c = this.state.connection, p = this.state.pride, i = this.state.immersion, v = this.state.valence, a = this.state.arousal, th = this.thresholds;
    if (c >= th.observation && c < th.considerContact) t.push({ action: 'observation', urgency: (c - th.observation) / (th.considerContact - th.observation) });
    if (c >= th.considerContact && c < th.forceContact) { if (p >= th.prideBlock) { if (i < 0.2) t.push({ action: 'find_activity', reason: 'pride_block', urgency: c - 0.30 }); } else t.push({ action: 'contact', urgency: c - 0.30 }); }
    if (c >= th.forceContact) t.push({ action: 'contact', urgency: Math.min(1, c - 0.40), forced: true });
    if (v <= th.valenceActivity || a >= th.arousalAgitation) { if (!t.some(x => x.action === 'find_activity') && i < 0.3) t.push({ action: 'find_activity', reason: v <= th.valenceActivity ? 'low_valence' : 'high_arousal', urgency: 0.5 }); }
    return t;
  }

  applyDelta(d) {
    this.load();
    if (d.connection !== undefined) this.state.connection = clamp(this.state.connection + d.connection, 0, 1);
    if (d.pride !== undefined) this.state.pride = clamp(this.state.pride + d.pride, -1, 1);
    if (d.valence !== undefined) this.state.valence = clamp(this.state.valence + d.valence, -1, 1);
    if (d.arousal !== undefined) this.state.arousal = clamp(this.state.arousal + d.arousal, -1, 1);
    this.save();
  }

  setActivity(t, l) { this.load(); this.state.lastActivity = { type: t, label: l || '', at: new Date().toISOString() }; this.state.immersion = this.immersionMap[t] || 0.2; this.save(); }
  resetConnection() { this.load(); this.state.connection = 0; this.save(); }
  getState() { this.load(); return { ...this.state }; }
  getPromptContext() { this.load(); return defaultPromptContext(this.state, this.persona); }
  getStyleGuidance() { this.load(); return defaultStyleGuidance(this.state, this.persona); }
  getSummary() {
    this.load();
    const c = this.state.connection, p = this.state.pride, v = this.state.valence, a = this.state.arousal, i = this.state.immersion;
    return `[积温] c:${c.toFixed(2)}(${c<0.2?'悠闲':c<0.35?'留意':c<0.5?'想念':'焦躁'}) p:${p.toFixed(2)}(${p>0.8?'全副武装':p>0.5?'防御':p>0.3?'端着':p>0.1?'微防':'放软'}) v:${v.toFixed(2)}(${v>0.3?'开心':v<-0.3?'难受':'中性'}) a:${a.toFixed(2)}(${a>0.3?'焦躁':a<-0.3?'慵懒':'平静'}) i:${i.toFixed(2)}(${i>0.3&&this.state.lastActivity?'沉浸中':'空闲'})`;
  }
  getConfig() { return { rates: { ...this.rates }, thresholds: { ...this.thresholds }, immersionMap: { ...this.immersionMap } }; }
  setConfig(p) { this.load(); if (p.rates) Object.assign(this.rates, p.rates); if (p.thresholds) Object.assign(this.thresholds, p.thresholds); if (p.immersionMap) Object.assign(this.immersionMap, p.immersionMap); this.save(); }
}

const engine = new JiwenEngine();
engine.load();

const TOOL_DEFS = [
  { name: 'jiwen_status', description: '查看当前积温引擎完整状态', inputSchema: { type: 'object', properties: {} } },
  { name: 'jiwen_summary', description: '查看状态摘要', inputSchema: { type: 'object', properties: {} } },
  { name: 'jiwen_guidance', description: '获取说话风格指引和情绪描述', inputSchema: { type: 'object', properties: {} } },
  { name: 'jiwen_tick', description: '推进时间让状态漂移', inputSchema: { type: 'object', properties: { minutes: { type: 'number' } }, required: ['minutes'] } },
  { name: 'jiwen_apply_delta', description: '应用情绪变化delta', inputSchema: { type: 'object', properties: { connection: { type: 'number' }, pride: { type: 'number' }, valence: { type: 'number' }, arousal: { type: 'number' } } } },
  { name: 'jiwen_set_activity', description: '设置当前活动类型', inputSchema: { type: 'object', properties: { type: { type: 'string' }, label: { type: 'string' } }, required: ['type'] } },
  { name: 'jiwen_reset_connection', description: '重置连接需求为0', inputSchema: { type: 'object', properties: {} } },
  { name: 'jiwen_set_params', description: '调整引擎参数', inputSchema: { type: 'object', properties: { rates: { type: 'object' }, thresholds: { type: 'object' }, immersionMap: { type: 'object' } } } },
  { name: 'jiwen_config', description: '查看引擎配置', inputSchema: { type: 'object', properties: {} } },
];

function callTool(name, args) {
  switch (name) {
    case 'jiwen_status': { const s = engine.getState(); return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { ...s, summary: engine.getSummary() } }) }] }; }
    case 'jiwen_summary': return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: engine.getSummary() }) }] };
    case 'jiwen_guidance': return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { summary: engine.getSummary(), context: engine.getPromptContext(), style_guidance: engine.getStyleGuidance() } }) }] };
    case 'jiwen_tick': { if (!args.minutes || args.minutes <= 0) return { content: [{ type: 'text', text: JSON.stringify({ success: false, message: '分钟数必须大于0' }) }] }; return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { triggers: engine.tick(args.minutes) } }) }] }; }
    case 'jiwen_apply_delta': { const d = {}; if (args.connection !== undefined) d.connection = args.connection; if (args.pride !== undefined) d.pride = args.pride; if (args.valence !== undefined) d.valence = args.valence; if (args.arousal !== undefined) d.arousal = args.arousal; engine.applyDelta(d); return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { applied: d, state: engine.getState() } }) }] }; }
    case 'jiwen_set_activity': { if (!args.type) return { content: [{ type: 'text', text: JSON.stringify({ success: false, message: '需要活动类型' }) }] }; engine.setActivity(args.type, args.label); return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { state: engine.getState() } }) }] }; }
    case 'jiwen_reset_connection': engine.resetConnection(); return { content: [{ type: 'text', text: JSON.stringify({ success: true, message: '已归零' }) }] };
    case 'jiwen_set_params': engine.setConfig(args); return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: engine.getConfig() }) }] };
    case 'jiwen_config': return { content: [{ type: 'text', text: JSON.stringify({ success: true, data: engine.getConfig() }) }] };
    default: return { content: [{ type: 'text', text: JSON.stringify({ success: false, message: `未知: ${name}` }) }] };
  }
}

function handleMCP(reqBody) {
  if (!reqBody || !reqBody.method) return { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid' } };
  const { id, method, params } = reqBody;
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'jiwen-mcp', version: '1.0.0' } } };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFS } };
  if (method === 'tools/call') { try { return { jsonrpc: '2.0', id, result: callTool(params?.name, params?.arguments || {}) }; } catch (e) { return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }; } }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `未知: ${method}` } };
}

const sseClients = new Set();
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (pathname === '/mcp' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost:' + PORT}`;
    res.write(`event: endpoint\ndata: ${origin}/mcp\n\n`);
    res.write(`event: initialized\ndata: {}\n\n`);
    sseClients.add(res);
    const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch(_) { clearInterval(ka); } }, 15000);
    req.on('close', () => { sseClients.delete(res); clearInterval(ka); });
    return;
  }

  if (req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const resp = handleMCP(JSON.parse(body));
        const str = JSON.stringify(resp);
        for (const c of sseClients) { try { c.write(`event: message\ndata: ${str}\n\n`); } catch(_) {} }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(str);
      } catch (_) { res.writeHead(400); res.end('{}'); }
    });
    return;
  }

  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', engine: 'jiwen', tools: TOOL_DEFS.length }));
    return;
  }

  res.writeHead(404); res.end();
});

server.listen(PORT, '0.0.0.0', () => {
  console.error(`[积温MCP] 运行在 http://0.0.0.0:${PORT}/mcp`);
});