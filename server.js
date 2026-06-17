const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');

const PORT = process.env.PORT || 8080;

// 平台文案
const platformNames = {
  xiaohongshu: '小红书',
  xiaolvshu: '微信贴图号（小绿书）',
  douyin: '抖音图文',
  gongzhonghao: '公众号'
};

const platformStyle = {
  xiaohongshu: '生活化、高颜值、精致感、强种草、真实感、封面标题醒目、配色清新或高级',
  xiaolvshu: '微信公众号贴图风格、信息密度适中、图文结合、标题清晰、适合滑屏阅读',
  douyin: '竖屏全屏、强视觉冲击、节奏感、情绪化、标题大字、适合快速滑动停留',
  gongzhonghao: '公众号配图风格、克制专业、信息图表感、品牌调性、适合长文插图'
};

// 工具：读取请求 body
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 工具：发送 JSON 响应
function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

// 工具：通用 HTTP 请求
function request({ protocol, hostname, port, path: reqPath, method, headers, body }) {
  return new Promise((resolve, reject) => {
    const mod = protocol === 'https:' ? https : http;
    const req = mod.request({ hostname, port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// 工具：解析 base64 data URL
function parseDataUrl(dataUrl) {
  const match = dataUrl.match(/^data:(.+);base64,(.+)$/);
  if (!match) throw new Error('Invalid base64 data URL');
  return { mime: match[1], buffer: Buffer.from(match[2], 'base64') };
}

// 工具：构建 multipart/form-data body
function buildMultipart(fields, fileField, fileBuffer, fileMime, fileName) {
  const boundary = '----NodeFormBoundary' + Math.random().toString(36).slice(2);
  const lines = [];

  for (const [key, value] of Object.entries(fields)) {
    lines.push(`--${boundary}`);
    lines.push(`Content-Disposition: form-data; name="${key}"`);
    lines.push('');
    lines.push(value);
  }

  lines.push(`--${boundary}`);
  lines.push(`Content-Disposition: form-data; name="${fileField}"; filename="${fileName}"`);
  lines.push(`Content-Type: ${fileMime}`);
  lines.push('');

  const head = Buffer.from(lines.join('\r\n') + '\r\n', 'utf-8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, fileBuffer, tail])
  };
}

// 工具：解析 JSON
function extractJson(text) {
  const code = text.match(/```json\s*([\s\S]*?)```/);
  if (code) text = code[1];
  const first = text.indexOf('[');
  const last = text.lastIndexOf(']');
  if (first === -1 || last === -1) throw new Error('未找到 JSON 数组');
  return JSON.parse(text.slice(first, last + 1));
}

// 静态文件服务
function serveStatic(req, res) {
  const parsed = url.parse(req.url, true);
  let pathname = parsed.pathname;
  if (pathname === '/') pathname = '/index.html';
  const filePath = path.join(__dirname, 'public', pathname);
  const ext = path.extname(filePath).toLowerCase();
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml'
  }[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not Found');
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Access-Control-Allow-Origin': '*'
    });
    res.end(data);
  });
}

// 调用云屋图生图 edits 接口
async function callYunwuEdit({ imageBase64, prompt, size, yunwuKey }) {
  const { mime, buffer } = parseDataUrl(imageBase64);

  const { contentType, body: formBody } = buildMultipart(
    { model: 'gpt-image-2-all', prompt, size, n: '1' },
    'image',
    buffer,
    mime,
    'base.png'
  );

  const result = await request({
    protocol: 'https:',
    hostname: 'yunwu.ai',
    path: '/v1/images/edits',
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${yunwuKey}`,
      'Content-Type': contentType,
      'Content-Length': formBody.length
    },
    body: formBody
  });

  if (result.status !== 200) {
    return { error: `图生图请求失败: ${result.body.toString()}`, status: result.status };
  }
  const data = JSON.parse(result.body.toString());
  const b64 = data.data?.[0]?.b64_json;
  if (!b64) return { error: '图生图接口未返回图片数据', status: 500 };
  return { imageBase64: `data:image/png;base64,${b64}` };
}

// API 路由
const routes = {
  'POST /api/breakdown': async (req, res) => {
    const body = JSON.parse(await readBody(req));
    const { topic, platform, count, size, deepseekKey } = body;
    const messages = [
      {
        role: 'system',
        content: `你是一位擅长${platformNames[platform]}内容运营与热点拆解的专家。请严格按照用户指定的发布平台和图片数量进行拆解。

绝对禁止：
- 输出任何思考过程、推理链、<think> 标签或类似内部推理内容。
- 输出与最终结果无关的冗余文字。

输出要求（使用 Markdown 排版，便于一眼看懂）：
1. 先用一个「核心判断」引用块概括：选题最该打什么人群、什么痛点、什么情绪钩子。
2. 用二级标题分块：核心受众、传播角度、热点方向、套图叙事结构。
3. 「热点方向」用 3-5 个加粗关键词 + 一句话解释的形式列出。
4. 「套图叙事结构」必须拆解为恰好 ${count} 张图。每张图用二级标题「图1」「图2」...「图${count}」。
5. 每张图内部用加粗小标题分点：主题、画面主体/构图、配色与风格、画面文字、叙事作用。
6. 第一张图必须作为整套图的风格与内容基底，详细描述其整体视觉风格、主色调、光影氛围、字体气质，确保后续图可以保持一致。
7. 平台适配要求：${platformStyle[platform]}。
8. 重要结论、数字、关键词必须用 **粗体** 标出。`
      },
      {
        role: 'user',
        content: `选题：${topic}\n发布平台：${platformNames[platform]}\n图片数量：${count} 张\n图片尺寸：${size}`
      }
    ];

    const result = await request({
      protocol: 'https:',
      hostname: 'api.deepseek.com',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${deepseekKey}`
      },
      body: Buffer.from(JSON.stringify({
        model: 'deepseek-v4-pro',
        messages,
        temperature: 0.8,
        max_tokens: 4096
      }))
    });

    if (result.status !== 200) {
      return json(res, result.status, { error: `DeepSeek 请求失败: ${result.body.toString()}` });
    }
    const data = JSON.parse(result.body.toString());
    let breakdown = data.choices?.[0]?.message?.content || '';
    // 移除 DeepSeek 等模型的思考过程标签
    breakdown = breakdown.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    json(res, 200, { breakdown });
  },

  'POST /api/prompts': async (req, res) => {
    const body = JSON.parse(await readBody(req));
    const { topic, platform, count, size, breakdown, deepseekKey } = body;
    const messages = [
      {
        role: 'system',
        content: `你是一位顶尖的 AI 绘画提示词工程师，专门为${platformNames[platform]}生成套图提示词。要求：
1. 根据下方选题拆解内容，生成 ${count} 张图片的英文 Stable Diffusion / DALL·E 风格提示词。
2. 第一张图是整套图的风格与内容基底，必须包含整体配色、视觉风格、构图、氛围等关键信息。
3. 后续图片必须与第一张图保持高度一致的风格、配色、光影、人物/物体特征。
4. 每张提示词只输出一段纯英文 prompt，不要解释、不要编号以外的额外文字。
5. 平台风格要求：${platformStyle[platform]}。
6. 输出严格 JSON 数组格式：["prompt1", "prompt2", ...]`
      },
      {
        role: 'user',
        content: `选题：${topic}\n发布平台：${platformNames[platform]}\n图片尺寸：${size}\n\n拆解内容：\n${breakdown}\n\n请生成 ${count} 张图片的提示词。`
      }
    ];

    const result = await request({
      protocol: 'https:',
      hostname: 'api.deepseek.com',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${deepseekKey}`
      },
      body: Buffer.from(JSON.stringify({
        model: 'deepseek-v4-pro',
        messages,
        temperature: 0.8,
        max_tokens: 4096
      }))
    });

    if (result.status !== 200) {
      return json(res, result.status, { error: `DeepSeek 请求失败: ${result.body.toString()}` });
    }
    const data = JSON.parse(result.body.toString());
    json(res, 200, { raw: data.choices?.[0]?.message?.content || '' });
  },

  'POST /api/generate-first': async (req, res) => {
    const body = JSON.parse(await readBody(req));
    const { prompt, size, yunwuKey, imageBase64 } = body;

    // 如果用户上传了参考图，使用图生图 edits 接口
    if (imageBase64) {
      const result = await callYunwuEdit({ imageBase64, prompt, size, yunwuKey });
      if (result.error) return json(res, result.status, { error: result.error });
      return json(res, 200, { imageBase64: result.imageBase64 });
    }

    const result = await request({
      protocol: 'https:',
      hostname: 'yunwu.ai',
      path: '/v1/images/generations',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${yunwuKey}`
      },
      body: Buffer.from(JSON.stringify({
        model: 'gpt-image-2-all',
        prompt,
        size,
        n: 1,
        response_format: 'b64_json'
      }))
    });

    if (result.status !== 200) {
      return json(res, result.status, { error: `生图请求失败: ${result.body.toString()}` });
    }
    const data = JSON.parse(result.body.toString());
    const b64 = data.data?.[0]?.b64_json;
    if (!b64) return json(res, 500, { error: '生图接口未返回图片数据' });
    json(res, 200, { imageBase64: `data:image/png;base64,${b64}` });
  },

  'POST /api/generate-next': async (req, res) => {
    const body = JSON.parse(await readBody(req));
    const { imageBase64, prompt, size, yunwuKey } = body;

    const result = await callYunwuEdit({ imageBase64, prompt, size, yunwuKey });
    if (result.error) return json(res, result.status, { error: result.error });
    json(res, 200, { imageBase64: result.imageBase64 });
  },

  'POST /api/evaluate': async (req, res) => {
    const body = JSON.parse(await readBody(req));
    const { topic, platform, images, geminiKey } = body;

    const parts = [{ text: `你是一位${platformNames[platform]}内容审核与运营专家。请对以下整套图文进行专业评估：
选题：${topic}
平台：${platformNames[platform]}
要求：
1. 从主题契合度、视觉一致性、平台适配性、信息传达、吸引力五个维度分别打分（满分 100）。
2. 给出综合总分（满分 100）。
3. 列出优点与可优化点。
4. 输出结构化的评估报告，使用清晰的中文标题与条目。` }];

    images.forEach((url, idx) => {
      const { mime, buffer } = parseDataUrl(url);
      parts.push({ text: `第 ${idx + 1} 张图：` });
      parts.push({ inline_data: { mime_type: mime, data: buffer.toString('base64') } });
    });

    const result = await request({
      protocol: 'https:',
      hostname: 'yunwu.ai',
      path: `/v1beta/models/gemini-3.5-flash:generateContent?key=${geminiKey}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.4, responseModalities: ['Text'] }
      }))
    });

    if (result.status !== 200) {
      return json(res, result.status, { error: `Gemini 请求失败: ${result.body.toString()}` });
    }
    const data = JSON.parse(result.body.toString());
    json(res, 200, { text: data.candidates?.[0]?.content?.parts?.[0]?.text || '' });
  }
};

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const routeKey = `${req.method} ${parsed.pathname}`;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  if (routes[routeKey]) {
    try {
      await routes[routeKey](req, res);
    } catch (e) {
      json(res, 500, { error: e.message });
    }
  } else {
    serveStatic(req, res);
  }
});

server.listen(PORT, () => {
  console.log(`套图生成工作流后端已启动: http://localhost:${PORT}`);
});
