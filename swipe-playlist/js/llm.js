// Gemini API クライアント（JSON Schema による構造化出力）
// - 直接呼び出し: ブラウザに API キーを保存（個人利用向け）
// - プロキシ経由: worker/gemini-proxy.js をデプロイすればキーをブラウザに置かずに済む

const API = 'https://generativelanguage.googleapis.com/v1beta';

export class GeminiClient {
  constructor({ apiKey, model, proxyUrl, proxyToken }) {
    this.apiKey = apiKey;
    this.model = model;
    this.proxyUrl = proxyUrl;
    this.proxyToken = proxyToken;
  }

  async json(prompt, schema) {
    // 新しい Interactions API を優先し、失敗したら従来の generateContent を試す
    let text;
    try {
      const data = await this.call('interactions', {
        model: this.model,
        input: prompt,
        response_format: { type: 'text', mime_type: 'application/json', schema },
      });
      text = extractText(data);
    } catch (e) {
      console.warn('Interactions API 失敗、generateContent で再試行', e);
      const data = await this.call('generateContent', {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
      });
      text = extractText(data);
    }
    if (!text) throw new Error('Gemini の応答が空です');
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  }

  async call(endpoint, body) {
    let res;
    if (this.proxyUrl) {
      res = await fetch(this.proxyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.proxyToken ? { 'x-proxy-token': this.proxyToken } : {}) },
        body: JSON.stringify({ endpoint, model: this.model, body }),
      });
    } else {
      const url = endpoint === 'interactions'
        ? `${API}/interactions`
        : `${API}/models/${encodeURIComponent(this.model)}:generateContent`;
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify(body),
      });
    }
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
}

function extractText(d) {
  if (!d) return '';
  if (typeof d.output_text === 'string') return d.output_text;
  const step = d.steps?.at?.(-1)?.content?.find?.((c) => typeof c.text === 'string');
  if (step) return step.text;
  const out = d.outputs?.filter?.((o) => typeof o.text === 'string').at(-1);
  if (out) return out.text;
  return d.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
}
