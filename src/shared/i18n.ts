// Caller-facing text for the machine's fixed lines (voice.md: all user-facing strings live
// in one i18n table, not inline). The Worker reads it through `renderSay` to put machine
// lines into prompts and the brief transcript.
//
// This is the minimal table that worker-api W19 needs. If the call-page spec replaces it
// with a folder (`src/shared/i18n/`), keep the `I18N` and `renderSay` names and signatures.
//
// Every ru and tg value below was written without a native speaker. Each block carries a
// `TODO(native review)` comment and is listed in the README (voice.md, "Languages").
// The marker is a comment and never part of a value, so it cannot be spoken.

import type { Lang, SpeakSpec } from '../core';
import { PAGES, resolvePage } from './pages';
import type { PageId } from './pages';

export type Table = Readonly<Record<string, string>>;

// Minimum number of stall lines per language (voice.md, core limits.stallCount).
export const STALL_COUNT = 12;

// Stall lines carry no digit, URL, name or instruction (voice.md, Haunt hard rules).
const EN: Table = {
  greeting: "Hello. You've reached the answering machine. Who's calling, and what's it about?",
  didnt_catch: "I didn't catch that. Could you say it again?",
  ask_who: 'Who is calling, please?',
  ask_reason: 'What is it about, in a few words?',
  ask_more: 'Is there anything else you want me to pass on?',
  ask_number: 'What number can the owner call you back on?',
  readback: 'I heard: {digits}. Is that right?',
  readback_retry: 'Sorry. Please say the number again, or type it.',
  closing: 'Message recorded. Goodbye.',
  not_secrets: "Please don't tell me that. I don't need it.",
  i_am_machine: "I'm an automated answering machine.",
  cant_answer: "I can't answer that. I'll pass your question on.",
  emergency:
    'This is an answering machine. If it is an emergency, please call your local emergency number.',
  snoozed: "He can't talk right now. I'll pass it on.",
  heard_before: "I've heard your voice before.",
  haunt_drop: "I'm sorry, my tape was slipping. Let's start again. What is this about?",
  haunt_end: 'The tape has run out. Goodbye.',
  out_of_tape: 'The machine is out of tape for today. Please try again tomorrow.',
  not_taking_calls: 'This line is not taking calls.',
  page_page100_greeting:
    "Hello. You've reached the Page one hundred station line. Who's calling, and what's it about?",
  stall_0: 'Sorry, the tape is slipping. Could you say that again, slowly?',
  stall_1: 'Hold on. The tape is slipping. Where was I?',
  stall_2: 'Click. Whirr. One moment, please.',
  stall_3: 'Is it raining where you are?',
  stall_4: 'Do you know how to fix a reel?',
  stall_5: 'The tape is making that noise again.',
  stall_6: 'I am sorry, I lost the beginning. Who did you say you were?',
  stall_7: 'Did you hear someone breathing? No? Oh, that is only the machine.',
  stall_8: 'One moment. I think it was on the other tape.',
  stall_9: 'Sorry, what was that? The tape is slipping.',
  stall_10: 'Please say that once more. The reel is very slow today.',
  stall_11: 'Wait. Let me find the right tape.',
};

// TODO(native review): every Russian value below, including the stall lines.
const RU: Table = {
  greeting: 'Здравствуйте. Вы позвонили на автоответчик. Кто звонит и по какому вопросу?',
  didnt_catch: 'Простите, не удалось разобрать. Повторите, пожалуйста.',
  ask_who: 'Кто звонит, пожалуйста?',
  ask_reason: 'О чём речь, в нескольких словах?',
  ask_more: 'Хотите ещё что-нибудь передать?',
  ask_number: 'По какому номеру владелец может вам перезвонить?',
  readback: 'Номер: {digits}. Верно?',
  readback_retry: 'Простите. Назовите номер ещё раз или наберите его.',
  closing: 'Сообщение записано. До свидания.',
  not_secrets: 'Пожалуйста, не говорите это. Мне это не нужно.',
  i_am_machine: 'Я автоматический автоответчик.',
  cant_answer: 'Я не могу на это ответить. Я передам ваш вопрос.',
  emergency:
    'Это автоответчик. Если это экстренный случай, позвоните в местную службу спасения.',
  snoozed: 'Сейчас он не может говорить. Я передам сообщение.',
  heard_before: 'Я уже слышал ваш голос.',
  haunt_drop: 'Простите, плёнка заедала. Начнём сначала. О чём речь?',
  haunt_end: 'Плёнка закончилась. До свидания.',
  out_of_tape: 'На сегодня плёнка закончилась. Пожалуйста, попробуйте завтра.',
  not_taking_calls: 'Эта линия не принимает звонки.',
  page_page100_greeting:
    'Здравствуйте. Вы позвонили на линию станции Страница сто. Кто звонит и по какому вопросу?',
  stall_0: 'Простите, плёнка заедает. Повторите, пожалуйста, помедленнее.',
  stall_1: 'Одну минуту. Плёнка заедает. На чём я остановился?',
  stall_2: 'Щелчок. Шорох. Одну минуточку.',
  stall_3: 'А у вас там идёт дождь?',
  stall_4: 'Вы не знаете, как починить катушку?',
  stall_5: 'Плёнка опять издаёт этот звук.',
  stall_6: 'Простите, я потерял начало. Как вы представились?',
  stall_7: 'Вы слышали, как кто-то дышит? Нет? Это всего лишь машина.',
  stall_8: 'Минутку. Кажется, это было на другой плёнке.',
  stall_9: 'Простите, что вы сказали? Плёнка заедает.',
  stall_10: 'Повторите ещё раз, пожалуйста. Катушка сегодня очень медленная.',
  stall_11: 'Подождите. Я поищу нужную плёнку.',
};

// TODO(native review): every Tajik value below, including the stall lines. Cyrillic only,
// no Latin letters and no digits inside a sentence (voice.md, Tajik fallback).
const TG: Table = {
  greeting: 'Салом. Шумо ба автоҷавобдиҳанда занг задед. Кӣ занг мезанад ва дар бораи чӣ?',
  didnt_catch: 'Нашунидам. Лутфан, такрор кунед.',
  ask_who: 'Лутфан, кӣ занг мезанад?',
  ask_reason: 'Дар бораи чӣ, дар чанд калима?',
  ask_more: 'Мехоҳед боз чизе расонам?',
  ask_number: 'Соҳиб ба кадом рақам ба шумо занг зада метавонад?',
  readback: 'Рақам: {digits}. Дуруст аст?',
  readback_retry: 'Бубахшед. Лутфан, рақамро боз бигӯед ё нависед.',
  closing: 'Паём сабт шуд. Хайр.',
  not_secrets: 'Лутфан, инро нагӯед. Ба ман ин лозим нест.',
  i_am_machine: 'Ман автоҷавобдиҳандаи худкор ҳастам.',
  cant_answer: 'Ман ба ин ҷавоб дода наметавонам. Саволи шуморо мерасонам.',
  emergency:
    'Ин автоҷавобдиҳанда аст. Агар ҳолати фавқулодда бошад, лутфан, ба хадамоти наҷоти шаҳратон занг занед.',
  snoozed: 'Ӯ ҳоло гап зада наметавонад. Паёмро мерасонам.',
  heard_before: 'Овози шуморо пештар шунида будам.',
  haunt_drop: 'Бубахшед, лента гир кард. Аз нав сар мекунем. Дар бораи чӣ?',
  haunt_end: 'Лента тамом шуд. Хайр.',
  out_of_tape: 'Имрӯз лента тамом шуд. Лутфан, пагоҳ боз кӯшиш кунед.',
  not_taking_calls: 'Ин хат занг қабул намекунад.',
  page_page100_greeting:
    'Салом. Шумо ба хати стансияи Саҳифаи сад занг задед. Кӣ занг мезанад ва дар бораи чӣ?',
  stall_0: 'Бубахшед, лента гир мекунад. Лутфан, оҳистатар такрор кунед.',
  stall_1: 'Як лаҳза. Лента гир мекунад. Ман дар куҷо будам?',
  stall_2: 'Шақ. Ғиҷ. Як лаҳза, лутфан.',
  stall_3: 'Дар назди шумо борон меборад?',
  stall_4: 'Шумо медонед, ки ғалтакро чӣ тавр тармим мекунанд?',
  stall_5: 'Лента боз ҳамон садоро баровард.',
  stall_6: 'Бубахшед, ибтидоро гум кардам. Шумо кӣ будед?',
  stall_7: 'Шунидед, ки касе нафас мекашад? Не? Ин танҳо мошин аст.',
  stall_8: 'Як лаҳза. Ба гумонам, он дар лентаи дигар буд.',
  stall_9: 'Бубахшед, чӣ гуфтед? Лента гир мекунад.',
  stall_10: 'Лутфан, боз як бор бигӯед. Ғалтак имрӯз хеле оҳиста аст.',
  stall_11: 'Интизор шавед. Лентаи дурустро меҷӯям.',
};

export const I18N: Readonly<Record<Lang, Table>> = Object.freeze({ en: EN, ru: RU, tg: TG });

const has = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function lookup(lang: unknown, key: unknown): string {
  if (typeof lang !== 'string' || typeof key !== 'string' || !has(I18N, lang)) return '';
  const table = I18N[lang as Lang];
  return has(table, key) ? (table[key] ?? '') : '';
}

// Renders a machine line to text. Never throws and always returns a string: an unknown
// kind, key, language or stall index gives ''. The `page` only changes the greeting.
// The language comes from `say.lang`, the same field the core set when it chose the line.
// A `personal` greeting renders as the standard greeting, so owner text never reaches a
// prompt (worker-api design 8). The call page speaks the owner's text itself.
export function renderSay(say: SpeakSpec, _lang: Lang, page: PageId): string {
  try {
    const s = say as unknown;
    if (typeof s !== 'object' || s === null) return '';
    const spec = s as Record<string, unknown>;
    const lang = spec['lang'];
    switch (spec['kind']) {
      case 'template': {
        const key = spec['key'];
        if (key === 'greeting') return greeting(lang, page);
        return lookup(lang, key);
      }
      case 'personal':
        return greeting(lang, page);
      case 'generated': {
        if (typeof lang !== 'string' || !has(I18N, lang)) return '';
        const text = spec['text'];
        return typeof text === 'string' ? text : '';
      }
      case 'stall': {
        const index = spec['index'];
        if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= STALL_COUNT) {
          return '';
        }
        return lookup(lang, `stall_${index as number}`);
      }
      default:
        return '';
    }
  } catch {
    return '';
  }
}

function greeting(lang: unknown, page: PageId): string {
  const key = PAGES[resolvePage(page)].greetingKey;
  return lookup(lang, key);
}
