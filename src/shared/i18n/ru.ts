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
  btn_backspace: 'Удалить последнюю цифру', // TODO(native review)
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

  // Owner deck (owner-deck R14.9). Placeholders are the same as in en.ts.

  // PIN gate (R1). The wrong-PIN line does not say whether the link or the PIN was wrong.
  deck_pin_title: 'Введите ПИН-код', // TODO(native review)
  deck_pin_label: 'ПИН-код', // TODO(native review)
  deck_pin_submit: 'Открыть пульт', // TODO(native review)
  deck_pin_invalid: 'ПИН-код состоит из 6–12 цифр.', // TODO(native review)
  deck_pin_wrong: 'Не получилось. Проверьте ссылку и ПИН-код и попробуйте ещё раз.', // TODO(native review)
  deck_pin_wait: 'Слишком много попыток. Подождите {seconds} с.', // TODO(native review)
  deck_logout: 'Выйти', // TODO(native review)

  // Filters and Tape_Index.
  deck_filter_label: 'Фильтр ленты', // TODO(native review)
  deck_filter_all: 'Все', // TODO(native review)
  deck_filter_real: 'Настоящие', // TODO(native review)
  deck_filter_sales: 'Продажи', // TODO(native review)
  deck_filter_scam: 'Мошенники', // TODO(native review)
  deck_filter_unsorted: 'Не разобраны', // TODO(native review)
  deck_kind_real: 'Настоящий', // TODO(native review)
  deck_kind_sales: 'Продажи', // TODO(native review)
  deck_kind_scam: 'Мошенник', // TODO(native review)
  deck_kind_unsorted: 'Не разобран', // TODO(native review)
  deck_tape_empty: 'Для этого фильтра на ленте ничего нет.', // TODO(native review)
  deck_tape_loading: 'Перематываю', // TODO(native review)
  deck_tape_more: 'Ещё плёнка', // TODO(native review)
  deck_marker_live: 'Идёт звонок', // TODO(native review)
  deck_marker_sorting: 'Разбираю', // TODO(native review)
  deck_marker_unread: 'Не прочитано', // TODO(native review)
  deck_marker_haunted: 'Заморочен', // TODO(native review)
  deck_marker_message: 'Сообщение', // TODO(native review)
  deck_unknown_caller: 'Неизвестный звонящий', // TODO(native review)
  deck_heard_name: 'со слов звонящего', // TODO(native review)
  deck_call_n: 'Звонок {n}', // TODO(native review)
  deck_repeat_busy: '{name} звонил(а) {n} раз, пока вы были заняты', // TODO(native review)
  deck_ghost_label: 'Более ранний звонок с того же устройства, {time}', // TODO(native review)
  deck_counter_label: 'Непрочитанных сообщений: {count}', // TODO(native review)

  // Mark as read and erase (R3).
  deck_mark_read: 'Отметить прочитанным', // TODO(native review)
  deck_mark_unread: 'Отметить непрочитанным', // TODO(native review)
  deck_erase: 'Стереть', // TODO(native review)
  deck_erase_confirm: 'Стереть сообщение от {caller}, {time}? Это нельзя отменить.', // TODO(native review)
  deck_erase_yes: 'Стереть', // TODO(native review)
  deck_erase_no: 'Оставить', // TODO(native review)

  // Slip (R4, R5).
  deck_slip_title: 'Пока вас не было', // TODO(native review)
  deck_slip_from: 'От кого', // TODO(native review)
  deck_slip_phone: 'Телефон', // TODO(native review)
  deck_slip_language: 'Язык', // TODO(native review)
  deck_slip_reason: 'Причина', // TODO(native review)
  deck_phone_confirmed: 'подтверждён, зачитан', // TODO(native review)
  deck_phone_refused: 'Отказался оставить номер', // TODO(native review)
  deck_phone_withheld: 'Номер скрыт', // TODO(native review)
  deck_language_line: '{caller}, сводка на языке: {owner}', // TODO(native review)
  deck_lang_en: 'английский', // TODO(native review)
  deck_lang_ru: 'русский', // TODO(native review)
  deck_lang_tg: 'таджикский', // TODO(native review)
  deck_tick_please_call: 'Прошу перезвонить', // TODO(native review)
  deck_tick_will_call_again: 'Позвонит ещё раз', // TODO(native review)
  deck_tick_wants_to_meet: 'Хочет встретиться', // TODO(native review)
  deck_tick_urgent: 'Срочно', // TODO(native review)
  deck_tick_on: 'отмечено', // TODO(native review)
  deck_tick_off: 'не отмечено', // TODO(native review)
  deck_could_not_classify: 'Звонок не удалось определить. Прочитайте расшифровку ниже.', // TODO(native review)
  deck_transcript_show: 'Показать расшифровку', // TODO(native review)
  deck_transcript_hide: 'Скрыть расшифровку', // TODO(native review)
  deck_transcript_caller: 'Звонящий', // TODO(native review)
  deck_transcript_machine: 'Автоответчик', // TODO(native review)
  deck_transcript_marker: 'расшифровано автоматически, проверьте формулировки', // TODO(native review)
  deck_stamp: 'Не перезванивать', // TODO(native review)
  deck_call_back: 'Перезвонить', // TODO(native review)
  deck_copy_number: 'Скопировать номер', // TODO(native review)
  deck_copied: 'Номер скопирован.', // TODO(native review)
  deck_copy_manual: 'Скопировать не получилось. Номер выделен, скопируйте его вручную.', // TODO(native review)
  deck_block_caller: 'Заблокировать звонящего', // TODO(native review)
  deck_name_and_rule: 'Имя и правило', // TODO(native review)

  // Playback and sound (R12, R13).
  deck_play: 'Воспроизвести сообщение', // TODO(native review)
  deck_playing: 'Воспроизводится', // TODO(native review)
  deck_skip: 'Пропустить', // TODO(native review)
  deck_sound: 'Звук', // TODO(native review)
  deck_no_voice: 'Голос недоступен. Реплики показаны текстом.', // TODO(native review)

  // Haunt and live (R9, R17.7).
  deck_haunt_start: 'Заморочить звонящего', // TODO(native review)
  deck_haunt_requested: 'Запрос отправлен', // TODO(native review)
  deck_haunt_stop: 'Прекратить', // TODO(native review)
  deck_haunt_stop_requested: 'Запрос на остановку отправлен', // TODO(native review)
  deck_haunt_counter: 'Вы отняли у мошенника {time}', // TODO(native review)
  deck_haunt_line: 'Автоответчик тянул время со звонящим {time}.', // TODO(native review)
  deck_haunt_claimed_real: 'Звонящий сказал, что он настоящий, пока его морочили', // TODO(native review)
  deck_call_ended: 'Звонок уже завершён', // TODO(native review)
  deck_announce_live: 'Поступает новый звонок.', // TODO(native review)
  deck_announce_haunt_done: 'Игра со звонящим закончена.', // TODO(native review)

  // Rule form and Callers panel (R8).
  deck_rule_title: 'Имя и правило', // TODO(native review)
  deck_rule_name: 'Имя', // TODO(native review)
  deck_rule_rule: 'Правило', // TODO(native review)
  deck_rule_snooze: 'Отложить на', // TODO(native review)
  deck_rule_greeting: 'Личное приветствие', // TODO(native review)
  deck_rule_greeting_count: '{count} из {max}', // TODO(native review)
  deck_rule_haunt_allow: 'Разрешить морочить этого звонящего', // TODO(native review)
  deck_rule_answer: 'Отвечать', // TODO(native review)
  deck_rule_answer_help: 'Автоответчик опросит звонящего и напишет сводку.', // TODO(native review)
  deck_rule_ignore: 'Игнорировать', // TODO(native review)
  deck_rule_ignore_help: 'Автоответчик не берёт трубку. На пульт ничего не попадёт.', // TODO(native review)
  deck_rule_haunt: 'Морочить', // TODO(native review)
  deck_rule_haunt_help: 'Автоответчик занимает звонящего медленными, растерянными ответами.', // TODO(native review)
  deck_rule_not_now: 'Не сейчас', // TODO(native review)
  deck_rule_not_now_help:
    'Автоответчик примет сообщение и не будет показывать его на пульте, пока не закончится отсрочка.', // TODO(native review)
  deck_rule_never: 'Никогда', // TODO(native review)
  deck_rule_never_help: 'Игнорировать навсегда. Отменить можно в списке звонящих.', // TODO(native review)
  deck_snooze_1h: '1 час', // TODO(native review)
  deck_snooze_tonight: 'До вечера', // TODO(native review)
  deck_snooze_until_cleared: 'Пока я не сниму', // TODO(native review)
  deck_rule_save: 'Сохранить', // TODO(native review)
  deck_rule_cancel: 'Отмена', // TODO(native review)
  deck_rule_note:
    'Правила «Игнорировать» и «Никогда» действуют на то же устройство при следующем звонке. Правило, сохранённое для подтверждённого номера, лишь задаёт имя и уведомляет вас, потому что в начале звонка номер ещё неизвестен.', // TODO(native review)
  deck_rule_secret_note: 'Звонящий никогда не узнает, что для него действует правило.', // TODO(native review)
  deck_rule_err_name: 'Имя должно быть от 1 до 60 символов.', // TODO(native review)
  deck_rule_err_snooze: 'Выберите, на сколько отложить.', // TODO(native review)
  deck_rule_err_greeting: 'Приветствие не должно быть длиннее 200 символов.', // TODO(native review)
  deck_callers_title: 'Звонящие', // TODO(native review)
  deck_callers_empty: 'Имён пока нет.', // TODO(native review)
  deck_callers_undo: 'Отменить', // TODO(native review)
  deck_callers_edit: 'Изменить', // TODO(native review)
  deck_callers_snooze_until: 'Отложено до {time}', // TODO(native review)
  deck_callers_snooze_ended: 'Отсрочка закончилась', // TODO(native review)
  deck_callers_greeting_set: 'Личное приветствие задано', // TODO(native review)

  // Settings (R14, R3.8).
  deck_settings_title: 'Настройки', // TODO(native review)
  deck_settings_lang: 'Ваш язык', // TODO(native review)
  deck_settings_default_rule: 'Правило по умолчанию для всех', // TODO(native review)
  deck_settings_haunt: 'Разрешить морочить звонящих', // TODO(native review)
  deck_settings_quiet: 'Тихие часы', // TODO(native review)
  deck_settings_quiet_start: 'Начало тихих часов (ЧЧ:ММ)', // TODO(native review)
  deck_settings_quiet_end: 'Конец тихих часов (ЧЧ:ММ)', // TODO(native review)
  deck_settings_timezone: 'Часовой пояс', // TODO(native review)
  deck_settings_country: 'Страна по умолчанию', // TODO(native review)
  deck_settings_retention: 'Сообщения удаляются через {days} дн.', // TODO(native review)
  deck_settings_quiet_note: 'Сообщения, принятые в тихие часы, помечаются как не срочные.', // TODO(native review)
  deck_settings_haunt_note:
    'Игра со звонящим начинается только при высокой уверенности в мошенничестве или когда вы нажмёте «Заморочить звонящего».', // TODO(native review)
  deck_settings_save: 'Сохранить настройки', // TODO(native review)
  deck_settings_saved: 'Настройки сохранены.', // TODO(native review)
  deck_settings_err_time: 'Используйте вид ЧЧ:ММ, например 22:00.', // TODO(native review)
  deck_settings_err_timezone: 'Введите часовой пояс, например Asia/Dushanbe.', // TODO(native review)
  deck_settings_invalid: 'Настройки не приняты. Проверьте значения и попробуйте ещё раз.', // TODO(native review)
  deck_erase_all: 'Стереть все плёнки', // TODO(native review)
  deck_erase_all_word: 'СТЕРЕТЬ', // TODO(native review)
  deck_erase_all_prompt: 'Чтобы стереть все сообщения, введите {word}.', // TODO(native review)
  deck_erase_all_confirm: 'Стереть все плёнки', // TODO(native review)

  // Check a message (R11).
  deck_check_title: 'Проверить сообщение', // TODO(native review)
  deck_check_label: 'Вставьте SMS или сообщение из мессенджера', // TODO(native review)
  deck_check_count: '{count} из {max}', // TODO(native review)
  deck_check_button: 'Проверить', // TODO(native review)
  deck_check_pending: 'Проверяю.', // TODO(native review)
  deck_check_err_empty: 'Сначала вставьте сообщение.', // TODO(native review)
  deck_check_err_too_long: 'Сообщение слишком длинное.', // TODO(native review)
  deck_check_invalid: 'Сообщение не принято. Проверьте текст и попробуйте ещё раз.', // TODO(native review)

  // Error lines (R15). The server message is never shown.
  deck_error_network: 'Нет связи с автоответчиком.', // TODO(native review)
  deck_error_internal: 'Внутри автоответчика что-то пошло не так. Попробуйте ещё раз.', // TODO(native review)
  deck_error_rate_limited: 'Слишком много запросов. Подождите {seconds} с.', // TODO(native review)
  deck_error_ai_unavailable: 'На сегодня плёнка закончилась. Повторите через {seconds} с.', // TODO(native review)
  deck_error_invalid_input: 'Это не принято. Проверьте и попробуйте ещё раз.', // TODO(native review)
  deck_error_unauthorized: 'Пожалуйста, введите ПИН-код снова.', // TODO(native review)
  deck_error_forbidden: 'Это запрещено.', // TODO(native review)
  deck_error_not_found: 'Этого сообщения больше нет на ленте.', // TODO(native review)
  deck_error_not_live: 'Звонок уже завершён', // TODO(native review)
  deck_error_busy: 'Автоответчик занят. Попробуйте через минуту.', // TODO(native review)
  deck_error_stale: 'Пока вы смотрели, данные изменились. Лента обновлена.', // TODO(native review)
  deck_error_setup_closed: 'Настройка уже закрыта.', // TODO(native review)
};
