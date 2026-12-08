import { createBot } from './bot.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const { bot } = createBot({ config });

if (!config.groupIds.length) {
  console.warn('GROUP_IDS не задан: бот будет охранять любую группу, куда его добавят. Узнайте id командой /chatid и пропишите его в .env.');
}

await bot.api.setMyCommands([{ command: 'id', description: 'Узнать свой Telegram id' }], { scope: { type: 'all_private_chats' } });
await bot.api.setMyCommands([
  { command: 'ban', description: 'Заблокировать (ответом на сообщение)' },
  { command: 'mute', description: 'Запретить писать, мин (ответом)' },
  { command: 'unmute', description: 'Разрешить писать (ответом)' },
  { command: 'unwarn', description: 'Сбросить предупреждения (ответом)' },
  { command: 'chatid', description: 'Показать id группы' },
], { scope: { type: 'all_chat_administrators' } });

const stop = () => bot.stop();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

await bot.start({
  // chat_member приходит только если запросить явно: без него не видно новичков в больших группах
  allowed_updates: ['message', 'edited_message', 'callback_query', 'chat_member', 'my_chat_member'],
  drop_pending_updates: true,
  onStart: me => console.log(`Бот-модератор @${me.username} запущен`),
});
