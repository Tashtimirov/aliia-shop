// Локальный запуск (свой компьютер или VPS): long polling, состояние в памяти.
// В Cloudflare бот работает через src/worker.ts.
import 'dotenv/config';
import { createBot } from './bot.ts';
import { loadConfig } from './config.ts';
import { ALLOWED_UPDATES, COMMANDS } from './commands.ts';
import { MemoryStore } from './store.ts';

const config = loadConfig(process.env);
const { bot, runJobs } = createBot({ config, store: new MemoryStore() });

if (!config.groupIds.length) {
  console.warn('GROUP_IDS не задан: бот будет охранять любую группу, куда его добавят. Узнайте id командой /chatid и пропишите его в .env.');
}
await bot.api.deleteWebhook(); // если раньше работал в Cloudflare
for (const c of COMMANDS) await bot.api.setMyCommands(c.commands, { scope: c.scope });

const timer = setInterval(() => { void runJobs(); }, 5000);
const stop = () => { clearInterval(timer); bot.stop(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

await bot.start({
  allowed_updates: [...ALLOWED_UPDATES],
  drop_pending_updates: true,
  onStart: me => console.log(`Бот-модератор @${me.username} запущен`),
});
