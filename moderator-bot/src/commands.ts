import type { BotCommand, BotCommandScope } from 'grammy/types';

export const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'chat_member', 'my_chat_member', 'business_connection', 'business_message', 'edited_business_message'] as const;

export const COMMANDS: { scope: BotCommandScope; commands: BotCommand[] }[] = [
  { scope: { type: 'all_private_chats' }, commands: [
    { command: 'order', description: 'Оформить заказ' },
    { command: 'orders', description: 'Открытые заказы (для Алии)' },
    { command: 'crm', description: 'Ссылка на CRM: все заказы и клиенты (для Алии)' },
    { command: 'content', description: 'Статистика постов и сторис Instagram (для Алии)' },
    { command: 'plan', description: 'Контент-план на неделю (для Алии)' },
    { command: 'assistant', description: 'ИИ-помощник в личке: включить или выключить' },
    { command: 'sizes', description: 'Таблицы размеров для ответов клиентам' },
    { command: 'calc', description: 'Посчитать цену в рублях: /calc 1490' },
    { command: 'templates', description: 'Заготовки: условия, данные, таможня, реквизиты' },
    { command: 'lessons', description: 'Чему помощник научился по вашим правкам' },
    { command: 'id', description: 'Узнать свой Telegram id' },
  ] },
  { scope: { type: 'all_chat_administrators' }, commands: [
    { command: 'ban', description: 'Заблокировать (ответом на сообщение)' },
    { command: 'mute', description: 'Запретить писать, мин (ответом)' },
    { command: 'unmute', description: 'Разрешить писать (ответом)' },
    { command: 'unwarn', description: 'Сбросить предупреждения (ответом)' },
    { command: 'chatid', description: 'Показать id группы' },
  ] },
];
