// Russian caller-facing text (voice.md template lines, call-page US-23.4, design 4.2).
// Typed as `Table`, so a missing key is a compile error.
//
// Register: polite "вы". Same rules as en.ts: calm, no exclamation marks, no emoji, no claim
// to be human, no promise on the owner's behalf, no verdict. Stall lines carry no digit, URL,
// name or instruction, and stay within 20 words.
//
// Nothing here has been reviewed by a native speaker yet. The marker sits in a comment on
// each entry, not in the value, because the i18n test rejects "TODO" inside values.

import type { Table } from './keys';

export const RU: Table = {
  // Template lines (voice.md "Template lines").
  greeting: 'Здравствуйте. Вы позвонили на автоответчик. Кто звонит и по какому вопросу?', // TODO(native review)
  didnt_catch: 'Я не расслышал. Повторите, пожалуйста.', // TODO(native review)
  ask_who: 'Кто звонит, пожалуйста?', // TODO(native review)
  ask_reason: 'По какому вопросу, в двух словах?', // TODO(native review)
  ask_more: 'Хотите ещё что-нибудь передать?', // TODO(native review)
  ask_number: 'На какой номер владелец может вам перезвонить?', // TODO(native review)
  readback: 'Я услышал: {digits}. Верно?', // TODO(native review)
  readback_retry: 'Простите. Назовите номер ещё раз или наберите его.', // TODO(native review)
  closing: 'Сообщение записано. До свидания.', // TODO(native review)
  not_secrets: 'Пожалуйста, не говорите мне это. Мне это не нужно.', // TODO(native review)
  i_am_machine: 'Я автоматический автоответчик.', // TODO(native review)
  cant_answer: 'Я не могу на это ответить. Я передам ваш вопрос.', // TODO(native review)
  emergency:
    'Это автоответчик. Если это экстренный случай, позвоните по местному номеру экстренной службы.', // TODO(native review)
  snoozed: 'Он сейчас не может говорить. Я передам.', // TODO(native review)
  heard_before: 'Я уже слышал этот голос.', // TODO(native review)
  haunt_drop: 'Простите, плёнка проскальзывала. Начнём сначала. По какому вопросу вы звоните?', // TODO(native review)
  haunt_end: 'Плёнка закончилась. До свидания.', // TODO(native review)
  out_of_tape: 'На сегодня плёнка закончилась. Пожалуйста, позвоните завтра.', // TODO(native review)
  not_taking_calls: 'Эта линия не принимает звонки.', // TODO(native review)

  // Haunt stall lines, 12 in total (STALL_COUNT).
  stall_0: 'Простите, плёнка проскальзывает. Повторите, пожалуйста, помедленнее.', // TODO(native review)
  stall_1: 'Подождите. Плёнка проскальзывает. На чём я остановился?', // TODO(native review)
  stall_2: 'Щёлк. Ж-ж-ж. Одну минуту, пожалуйста.', // TODO(native review)
  stall_3: 'У вас там идёт дождь?', // TODO(native review)
  stall_4: 'Вы не знаете, как чинить катушку?', // TODO(native review)
  stall_5: 'Опять этот шум на плёнке.', // TODO(native review)
  stall_6: 'Простите, я потерял начало. Как вы сказали, кто вы?', // TODO(native review)
  stall_7: 'Вы слышали, как кто-то дышит? Нет? А, это просто автоответчик.', // TODO(native review)
  stall_8: 'Одну минуту. Кажется, это было на другой плёнке.', // TODO(native review)
  stall_9: 'Простите, что вы сказали? Плёнка проскальзывает.', // TODO(native review)
  stall_10: 'Скажите ещё раз, пожалуйста. Катушка сегодня очень медленная.', // TODO(native review)
  stall_11: 'Подождите. Найду нужную плёнку.', // TODO(native review)

  // Page copy. The Page 100 copy follows docs/design/call.html.
  page_default_tape: 'Автоответчик', // TODO(native review)
  page_default_title: 'Вы звоните на автоответчик.', // TODO(native review)
  page_default_sub:
    'Автоответчик снимет трубку, задаст несколько вопросов и запишет ваши слова для владельца.', // TODO(native review)
  page_default_greeting: 'Здравствуйте. Вы позвонили на автоответчик. Кто звонит и по какому вопросу?', // TODO(native review)
  page_default_ended_sub: 'Ваше сообщение у владельца.', // TODO(native review)

  page_page100_tape: 'Страница 100: линия станции', // TODO(native review)
  page_page100_title: 'Вы позвонили на линию станции Page 100.', // TODO(native review)
  page_page100_sub:
    'Оставьте сообщение для телетекст-станции: поправку, идею для страницы или то, что вы увидели на 666.', // TODO(native review)
  page_page100_greeting:
    'Page 100, линия станции. Передатчик работает без присмотра. Кто звонит и что вы увидели?', // TODO(native review)
  page_page100_ended_sub: 'Ваше сообщение у станции.', // TODO(native review)

  // Notices, shown before the microphone opens (privacy.md section 1).
  notice_machine: 'Вы разговариваете с автоматическим автоответчиком.', // TODO(native review)
  notice:
    'Вы разговариваете с автоматическим автоответчиком. То, что вы скажете, сохраняется для владельца в виде текста. Звук не сохраняется.', // TODO(native review)
  notice_number: 'Если вы оставите номер для обратного звонка, владелец может его сохранить.', // TODO(native review)
  tajik_note:
    'Таджикского голоса нет. Приветствие записано заранее. Вопросы появляются в виде текста, и их читает русский голос.', // TODO(native review)
  no_voice:
    'На этом устройстве нет голоса для этого языка. Реплики автоответчика показаны текстом.', // TODO(native review)
  cant_record:
    'Этот браузер не может записывать с микрофона. Пожалуйста, откройте страницу в Chrome или Safari.', // TODO(native review)
  mic_blocked:
    'Микрофон заблокирован или не найден. Разрешите его в настройках браузера и снова нажмите «Позвонить».', // TODO(native review)

  // Buttons.
  btn_call: 'Позвонить', // TODO(native review)
  btn_talk: 'Удерживайте и говорите', // TODO(native review)
  btn_release: 'Отпустите, когда закончите', // TODO(native review)
  btn_yes: 'Да, верно', // TODO(native review)
  btn_no: 'Нет, неверно', // TODO(native review)
  btn_type_number: 'Набрать номер', // TODO(native review)
  btn_use_number: 'Использовать этот номер', // TODO(native review)
  btn_no_number: 'Не хочу оставлять номер', // TODO(native review)
  btn_back: 'Назад', // TODO(native review)
  btn_hangup: 'Повесить трубку', // TODO(native review)
  btn_call_again: 'Позвонить снова', // TODO(native review)

  // Hints, errors and end screens.
  hold_hint: 'Удерживайте кнопку, пока говорите. Отпустите, когда закончите.', // TODO(native review)
  send_failed: 'Не получилось отправить. Удерживайте кнопку и скажите ещё раз.', // TODO(native review)
  number_invalid: 'Это не похоже на номер телефона. Проверьте его и попробуйте ещё раз.', // TODO(native review)
  number_noted: 'Принято.', // TODO(native review)
  unavailable: 'Автоответчик сейчас не отвечает. Пожалуйста, попробуйте позже.', // TODO(native review)
  too_many_calls: 'С этого подключения слишком много звонков. Пожалуйста, попробуйте позже.', // TODO(native review)
  line_dropped: 'Линия оборвалась. Пожалуйста, позвоните снова.', // TODO(native review)
  hung_up: 'Звонок завершён.', // TODO(native review)
  ended_sub: 'Ваше сообщение у владельца.', // TODO(native review)
  ended_number: 'Ваш номер: {digits}', // TODO(native review)
  greeting_clip_playing: 'Воспроизводится записанное приветствие.', // TODO(native review)
  privacy_link: 'Конфиденциальность', // TODO(native review)

  // Status line, one per state (US-19.4).
  status_connecting: 'Соединяю.', // TODO(native review)
  status_speaking: 'Автоответчик говорит.', // TODO(native review)
  status_your_turn: 'Ваша очередь. Говорите после сигнала.', // TODO(native review)
  status_recording: 'Идёт запись. Отпустите, когда закончите.', // TODO(native review)
  status_thinking: 'Одну минуту.', // TODO(native review)
  status_ended: 'Звонок завершён.', // TODO(native review)
};
