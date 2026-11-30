import { getPlatformProxy } from 'wrangler';
const { env, dispose } = await getPlatformProxy<{ AI: Ai }>();
const models = ['@cf/meta/llama-3.1-8b-instruct', '@cf/meta/llama-3.1-8b-instruct-fast', '@cf/meta/llama-3.1-8b-instruct-fp8', '@cf/meta/llama-3.2-3b-instruct', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-4-scout-17b-16e-instruct'];
for (const m of models) {
  const t = Date.now();
  try {
    const out: any = await env.AI.run(m as any, { messages: [{ role: 'system', content: 'Answer only JSON {"kind":"REAL|SALES|SCAM"}' }, { role: 'user', content: 'Это служба безопасности банка, назовите код из СМС.' }], max_tokens: 40 });
    console.log('OK  ', m, Date.now() - t, 'ms', JSON.stringify(out.response ?? out.choices?.[0]?.message?.content ?? out).slice(0, 80));
  } catch (e: any) { console.log('FAIL', m, String(e.message).slice(0, 110)); }
}
await dispose();
