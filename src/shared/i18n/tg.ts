// Tajik caller-facing text (voice.md template lines and "Tajik fallback", call-page US-23.4,
// design 4.2). Typed as `Table`, so a missing key is a compile error.
//
// Tajik Cyrillic, polite "шумо", short common words. No Latin letters and no digits inside
// sentences, because a Russian voice reads these lines aloud (the only Latin text allowed
// is the `{digits}` placeholder). Numbers in page copy are spelled out as words.
// Stall lines carry no digit, URL, name or instruction, and stay within 20 words.
//
// Nothing here has been reviewed by a native speaker yet. The marker sits in a comment on
// each entry, not in the value, because the i18n test rejects "TODO" inside values.

import type { Table } from './keys';

export const TG: Table = {
  // Template lines (voice.md "Template lines").
  greeting: 'Салом. Шумо ба автоҷавобдиҳанда занг задед. Кӣ занг мезанад ва дар бораи чӣ?', // TODO(native review)
  didnt_catch: 'Ман нашунидам. Лутфан, такрор кунед.', // TODO(native review)
  ask_who: 'Лутфан, кӣ занг мезанад?', // TODO(native review)
  ask_reason: 'Дар бораи чӣ? Бо якчанд калима.', // TODO(native review)
  ask_more: 'Боз чизе мехоҳед расонам?', // TODO(native review)
  ask_number: 'Соҳиб ба кадом рақам ба шумо занг зада метавонад?', // TODO(native review)
  readback: 'Ман шунидам: {digits}. Дуруст аст?', // TODO(native review)
  readback_retry: 'Бубахшед. Лутфан, рақамро боз бигӯед ё нависед.', // TODO(native review)
  closing: 'Паём сабт шуд. Хайр.', // TODO(native review)
  not_secrets: 'Лутфан, инро ба ман нагӯед. Ба ман ин лозим нест.', // TODO(native review)
  i_am_machine: 'Ман автоҷавобдиҳандаи худкор ҳастам.', // TODO(native review)
  cant_answer: 'Ман ба ин ҷавоб дода наметавонам. Саволи шуморо мерасонам.', // TODO(native review)
  emergency:
    'Ин автоҷавобдиҳанда аст. Агар ҳолати фаврӣ бошад, лутфан, ба рақами хадамоти фаврии маҳаллӣ занг занед.', // TODO(native review)
  snoozed: 'Ӯ ҳоло гап зада наметавонад. Ман мерасонам.', // TODO(native review)
  heard_before: 'Ман ин овозро пештар шунида будам.', // TODO(native review)
  haunt_drop: 'Бубахшед, лента лағжид. Аз сар мегирем. Дар бораи чӣ занг задед?', // TODO(native review)
  haunt_end: 'Лента тамом шуд. Хайр.', // TODO(native review)
  out_of_tape: 'Лентаи имрӯза тамом шуд. Лутфан, пагоҳ боз занг занед.', // TODO(native review)
  not_taking_calls: 'Ин хат занг қабул намекунад.', // TODO(native review)

  // Haunt stall lines, 12 in total (STALL_COUNT). Fixed text only: free Tajik generation is
  // not used in Haunt (voice.md).
  stall_0: 'Бубахшед, лента лағжида истодааст. Лутфан, оҳистатар такрор кунед.', // TODO(native review)
  stall_1: 'Як лаҳза. Лента лағжида истодааст. Ман куҷо будам?', // TODO(native review)
  stall_2: 'Клик. Ззз. Як лаҳза, лутфан.', // TODO(native review)
  stall_3: 'Дар ҷои шумо борон меборад?', // TODO(native review)
  stall_4: 'Шумо медонед, ғалтакро чӣ тавр таъмир мекунанд?', // TODO(native review)
  stall_5: 'Лента боз ҳамон садоро баровард.', // TODO(native review)
  stall_6: 'Бубахшед, аввалашро гум кардам. Шумо кӣ будед гуфтед?', // TODO(native review)
  stall_7: 'Шунидед, касе нафас кашид? Не? А, ин танҳо автоҷавобдиҳанда аст.', // TODO(native review)
  stall_8: 'Як лаҳза. Ба гумонам, он дар лентаи дигар буд.', // TODO(native review)
  stall_9: 'Бубахшед, чӣ гуфтед? Лента лағжида истодааст.', // TODO(native review)
  stall_10: 'Лутфан, боз як бор бигӯед. Ғалтак имрӯз хеле суст аст.', // TODO(native review)
  stall_11: 'Интизор шавед. Лентаи дурустро меёбам.', // TODO(native review)

  // Page copy. The Page 100 copy follows docs/design/call.html. Latin names and numbers are
  // written in Cyrillic words so the Russian voice reads them.
  page_default_tape: 'Автоҷавобдиҳанда', // TODO(native review)
  page_default_title: 'Шумо ба автоҷавобдиҳанда занг задед.', // TODO(native review)
  page_default_sub:
    'Автоҷавобдиҳанда ҷавоб медиҳад, якчанд савол мекунад ва гапи шуморо барои соҳиб менависад.', // TODO(native review)
  page_default_greeting: 'Салом. Шумо ба автоҷавобдиҳанда занг задед. Кӣ занг мезанад ва дар бораи чӣ?', // TODO(native review)
  page_default_ended_sub: 'Паёми шумо назди соҳиб аст.', // TODO(native review)

  page_page100_tape: 'Саҳифаи сад: хати стансия', // TODO(native review)
  page_page100_title: 'Шумо ба хати стансияи Саҳифаи сад занг задед.', // TODO(native review)
  page_page100_sub:
    'Барои стансияи телетекст паём гузоред: ислоҳ, фикр барои саҳифа ё чизе, ки дидед.', // TODO(native review)
  page_page100_greeting:
    'Саҳифаи сад, хати стансия. Фиристанда бе нигаҳбон кор мекунад. Кӣ занг мезанад ва чӣ дидед?', // TODO(native review)
  page_page100_ended_sub: 'Паёми шумо назди стансия аст.', // TODO(native review)

  // Notices, shown before the microphone opens (privacy.md section 1).
  notice_machine: 'Шумо бо автоҷавобдиҳандаи худкор гап мезанед.', // TODO(native review)
  notice:
    'Шумо бо автоҷавобдиҳандаи худкор гап мезанед. Гапи шумо барои соҳиб ҳамчун матн нигоҳ дошта мешавад. Садо нигоҳ дошта намешавад.', // TODO(native review)
  notice_number: 'Агар рақами занг задан гузоред, соҳиб метавонад онро нигоҳ дорад.', // TODO(native review)
  tajik_note:
    'Овози тоҷикӣ нест. Салом аз пеш сабт шудааст. Саволҳо ҳамчун матн менамоянд ва овози русӣ онҳоро мехонад.', // TODO(native review)
  no_voice:
    'Дар ин дастгоҳ барои ин забон овоз нест. Гапҳои автоҷавобдиҳанда ҳамчун матн нишон дода мешаванд.', // TODO(native review)
  cant_record:
    'Ин браузер аз микрофон сабт карда наметавонад. Лутфан, саҳифаро дар Хром ё Сафари кушоед.', // TODO(native review)
  mic_blocked:
    'Микрофон баста аст ё ёфт нашуд. Дар танзимоти браузер иҷозат диҳед ва боз «Занг задан»-ро пахш кунед.', // TODO(native review)

  // Buttons.
  btn_call: 'Занг задан', // TODO(native review)
  btn_talk: 'Нигоҳ доред ва гап занед', // TODO(native review)
  btn_release: 'Тамом шуд, раҳо кунед', // TODO(native review)
  btn_yes: 'Бале, дуруст аст', // TODO(native review)
  btn_no: 'Не, нодуруст аст', // TODO(native review)
  btn_type_number: 'Рақамро нависед', // TODO(native review)
  btn_use_number: 'Ин рақамро истифода баред', // TODO(native review)
  btn_no_number: 'Намехоҳам рақам гузорам', // TODO(native review)
  btn_back: 'Ба қафо', // TODO(native review)
  btn_backspace: 'Рақами охиринро нест кунед', // TODO(native review)
  btn_hangup: 'Гӯшакро гузоштан', // TODO(native review)
  btn_call_again: 'Боз занг задан', // TODO(native review)

  // Hints, errors and end screens.
  hold_hint: 'Тугмаро нигоҳ доред ва гап занед. Баъд раҳо кунед.', // TODO(native review)
  send_failed: 'Нарафт. Лутфан, тугмаро нигоҳ доред ва боз бигӯед.', // TODO(native review)
  number_invalid: 'Ин ба рақами телефон монанд нест. Лутфан, санҷед ва боз кӯшиш кунед.', // TODO(native review)
  number_noted: 'Қабул шуд.', // TODO(native review)
  unavailable: 'Автоҷавобдиҳанда ҳоло ҷавоб намедиҳад. Лутфан, баъдтар кӯшиш кунед.', // TODO(native review)
  too_many_calls: 'Аз ин пайваст хеле зиёд занг шуд. Лутфан, баъдтар кӯшиш кунед.', // TODO(native review)
  line_dropped: 'Хат катъ шуд. Лутфан, боз занг занед.', // TODO(native review)
  hung_up: 'Занг тамом шуд.', // TODO(native review)
  ended_sub: 'Паёми шумо назди соҳиб аст.', // TODO(native review)
  ended_number: 'Рақами шумо: {digits}', // TODO(native review)
  greeting_clip_playing: 'Саломи сабтшуда садо дода истодааст.', // TODO(native review)
  privacy_link: 'Махфият', // TODO(native review)

  // Status line, one per state (US-19.4).
  status_connecting: 'Пайваст мешавад.', // TODO(native review)
  status_speaking: 'Автоҷавобдиҳанда гап мезанад.', // TODO(native review)
  status_your_turn: 'Навбати шумо. Баъд аз садо гап занед.', // TODO(native review)
  status_recording: 'Сабт меравад. Тамом шуд, раҳо кунед.', // TODO(native review)
  status_thinking: 'Як лаҳза.', // TODO(native review)
  status_ended: 'Занг тамом шуд.', // TODO(native review)

  // Owner deck (owner-deck R14.9). Placeholders are the same as in en.ts. The deck is read
  // by the owner on screen, so these lines are text only. The time format is written
  // СС:ДД (соат:дақиқа).

  // PIN gate (R1). The wrong-PIN line does not say whether the link or the PIN was wrong.
  deck_pin_title: 'Рамзи ПИН-ро ворид кунед', // TODO(native review)
  deck_pin_label: 'ПИН', // TODO(native review)
  deck_pin_submit: 'Кушодани пулт', // TODO(native review)
  deck_pin_invalid: 'ПИН аз 6 то 12 рақам иборат аст.', // TODO(native review)
  deck_pin_wrong: 'Нашуд. Истинод ва ПИН-ро санҷед ва боз кӯшиш кунед.', // TODO(native review)
  deck_pin_wait: 'Кӯшишҳо хеле зиёданд. Лутфан, {seconds} сония интизор шавед.', // TODO(native review)
  deck_logout: 'Баромадан', // TODO(native review)

  // Filters and Tape_Index.
  deck_filter_label: 'Филтри лента', // TODO(native review)
  deck_filter_all: 'Ҳама', // TODO(native review)
  deck_filter_real: 'Воқеӣ', // TODO(native review)
  deck_filter_sales: 'Фурӯш', // TODO(native review)
  deck_filter_scam: 'Қаллобӣ', // TODO(native review)
  deck_filter_unsorted: 'Ҷудо нашудааст', // TODO(native review)
  deck_kind_real: 'Воқеӣ', // TODO(native review)
  deck_kind_sales: 'Фурӯш', // TODO(native review)
  deck_kind_scam: 'Қаллобӣ', // TODO(native review)
  deck_kind_unsorted: 'Ҷудо нашудааст', // TODO(native review)
  deck_tape_empty: 'Барои ин филтр дар лента чизе нест.', // TODO(native review)
  deck_tape_loading: 'Лента бозпеч мешавад', // TODO(native review)
  deck_tape_more: 'Лентаи бештар', // TODO(native review)
  deck_marker_live: 'Занг идома дорад', // TODO(native review)
  deck_marker_sorting: 'Ҷудо карда истодаам', // TODO(native review)
  deck_marker_unread: 'Нахондашуда', // TODO(native review)
  deck_marker_haunted: 'Саргардон карда шуд', // TODO(native review)
  deck_marker_message: 'Паём', // TODO(native review)
  deck_unknown_caller: 'Занганда ношинос', // TODO(native review)
  deck_heard_name: 'аз гуфтаи занганда', // TODO(native review)
  deck_call_n: 'Занги {n}', // TODO(native review)
  deck_repeat_busy: '{name} дар вақти банд буданатон {n} бор занг зад', // TODO(native review)
  deck_ghost_label: 'Занги пештара аз ҳамин дастгоҳ, {time}', // TODO(native review)
  deck_counter_label: 'Паёмҳои нахондашуда: {count}', // TODO(native review)

  // Mark as read and erase (R3).
  deck_mark_read: 'Хондашуда қайд шавад', // TODO(native review)
  deck_mark_unread: 'Нахондашуда қайд шавад', // TODO(native review)
  deck_erase: 'Пок кардан', // TODO(native review)
  deck_erase_confirm: 'Паёми {caller}, {time} пок карда шавад? Инро баргардонидан мумкин нест.', // TODO(native review)
  deck_erase_yes: 'Пок кардан', // TODO(native review)
  deck_erase_no: 'Нигоҳ доштан', // TODO(native review)

  // Slip (R4, R5).
  deck_slip_title: 'Ҳангоми набудани шумо', // TODO(native review)
  deck_slip_from: 'Аз кӣ', // TODO(native review)
  deck_slip_phone: 'Телефон', // TODO(native review)
  deck_slip_language: 'Забон', // TODO(native review)
  deck_slip_reason: 'Сабаб', // TODO(native review)
  deck_phone_confirmed: 'тасдиқ шуд, хонда шуд', // TODO(native review)
  deck_phone_refused: 'Рақам гузоштанро рад кард', // TODO(native review)
  deck_phone_withheld: 'Рақам пинҳон аст', // TODO(native review)
  deck_language_line: '{caller}, хулоса ба забони {owner}', // TODO(native review)
  deck_lang_en: 'англисӣ', // TODO(native review)
  deck_lang_ru: 'русӣ', // TODO(native review)
  deck_lang_tg: 'тоҷикӣ', // TODO(native review)
  deck_tick_please_call: 'Лутфан, занг занед', // TODO(native review)
  deck_tick_will_call_again: 'Боз занг мезанад', // TODO(native review)
  deck_tick_wants_to_meet: 'Мехоҳад вохӯрад', // TODO(native review)
  deck_tick_urgent: 'Фаврӣ', // TODO(native review)
  deck_tick_on: 'қайд шудааст', // TODO(native review)
  deck_tick_off: 'қайд нашудааст', // TODO(native review)
  deck_could_not_classify: 'Занг ҷудо карда нашуд. Матнро дар поён хонед.', // TODO(native review)
  deck_transcript_show: 'Нишон додани матн', // TODO(native review)
  deck_transcript_hide: 'Пинҳон кардани матн', // TODO(native review)
  deck_transcript_caller: 'Занганда', // TODO(native review)
  deck_transcript_machine: 'Автоҷавобдиҳанда', // TODO(native review)
  deck_transcript_marker: 'худкор навишта шудааст, суханонро санҷед', // TODO(native review)
  deck_stamp: 'Занг назанед', // TODO(native review)
  deck_call_back: 'Занг задан', // TODO(native review)
  deck_copy_number: 'Нусха гирифтани рақам', // TODO(native review)
  deck_copied: 'Рақам нусха шуд.', // TODO(native review)
  deck_copy_manual: 'Нусха нашуд. Рақам људо шудааст, онро бо даст нусха гиред.', // TODO(native review)
  deck_block_caller: 'Манъ кардани занганда', // TODO(native review)
  deck_name_and_rule: 'Ном ва қоида', // TODO(native review)

  // Playback and sound (R12, R13).
  deck_play: 'Шунидани паём', // TODO(native review)
  deck_playing: 'Садо дода истодааст', // TODO(native review)
  deck_skip: 'Гузаштан', // TODO(native review)
  deck_sound: 'Садо', // TODO(native review)
  deck_no_voice: 'Овоз нест. Гапҳо ҳамчун матн нишон дода мешаванд.', // TODO(native review)

  // Haunt and live (R9, R17.7).
  deck_haunt_start: 'Саргардон кардани занганда', // TODO(native review)
  deck_haunt_requested: 'Дархост фиристода шуд', // TODO(native review)
  deck_haunt_stop: 'Қатъ кардан', // TODO(native review)
  deck_haunt_stop_requested: 'Дархости қатъ фиристода шуд', // TODO(native review)
  deck_haunt_counter: 'Шумо аз қаллоб {time} вақт гирифтед', // TODO(native review)
  deck_haunt_line: 'Автоҷавобдиҳанда зангандаро {time} нигоҳ дошт.', // TODO(native review)
  deck_haunt_claimed_real: 'Занганда гуфт, ки воқеӣ аст, дар ҳоле ки саргардон карда мешуд', // TODO(native review)
  deck_call_ended: 'Занг аллакай тамом шудааст', // TODO(native review)
  deck_announce_live: 'Занги нав меояд.', // TODO(native review)
  deck_announce_haunt_done: 'Саргардон кардан тамом шуд.', // TODO(native review)

  // Rule form and Callers panel (R8).
  deck_rule_title: 'Ном ва қоида', // TODO(native review)
  deck_rule_name: 'Ном', // TODO(native review)
  deck_rule_rule: 'Қоида', // TODO(native review)
  deck_rule_snooze: 'Ба таъхир гузоштан барои', // TODO(native review)
  deck_rule_greeting: 'Саломи шахсӣ', // TODO(native review)
  deck_rule_greeting_count: '{count} аз {max}', // TODO(native review)
  deck_rule_haunt_allow: 'Саргардон кардани ин занганда иҷозат аст', // TODO(native review)
  deck_rule_answer: 'Ҷавоб додан', // TODO(native review)
  deck_rule_answer_help: 'Автоҷавобдиҳанда зангандаро мепурсад ва хулоса менависад.', // TODO(native review)
  deck_rule_ignore: 'Нодида гирифтан', // TODO(native review)
  deck_rule_ignore_help: 'Автоҷавобдиҳанда ҷавоб намедиҳад. Ба пулт чизе намеояд.', // TODO(native review)
  deck_rule_haunt: 'Саргардон кардан', // TODO(native review)
  deck_rule_haunt_help: 'Автоҷавобдиҳанда зангандаро бо ҷавобҳои суст ва саргардон машғул медорад.', // TODO(native review)
  deck_rule_not_now: 'Ҳозир не', // TODO(native review)
  deck_rule_not_now_help:
    'Автоҷавобдиҳанда паём мегирад ва то анҷоми таъхир онро дар пулт нишон намедиҳад.', // TODO(native review)
  deck_rule_never: 'Ҳеҷ гоҳ', // TODO(native review)
  deck_rule_never_help: 'Барои ҳамеша нодида гирифта мешавад. Дар рӯйхати зангандагон баргардонидан мумкин аст.', // TODO(native review)
  deck_snooze_1h: 'Як соат', // TODO(native review)
  deck_snooze_tonight: 'То бегоҳ', // TODO(native review)
  deck_snooze_until_cleared: 'То даме ки ман бардорам', // TODO(native review)
  deck_rule_save: 'Нигоҳ доштан', // TODO(native review)
  deck_rule_cancel: 'Бекор кардан', // TODO(native review)
  deck_rule_note:
    'Қоидаҳои «Нодида гирифтан» ва «Ҳеҷ гоҳ» ҳангоми занги навбатӣ барои ҳамон дастгоҳ амал мекунанд. Қоидае, ки барои рақами тасдиқшуда нигоҳ дошта мешавад, танҳо ном мемонад ва ба шумо хабар медиҳад, чунки дар оғози занг рақам ҳоло маълум нест.', // TODO(native review)
  deck_rule_secret_note: 'Занганда ҳеҷ гоҳ намефаҳмад, ки барои ӯ қоида амал мекунад.', // TODO(native review)
  deck_rule_err_name: 'Ном бояд аз 1 то 60 аломат бошад.', // TODO(native review)
  deck_rule_err_snooze: 'Интихоб кунед, ки то кай ба таъхир гузошта шавад.', // TODO(native review)
  deck_rule_err_greeting: 'Салом бояд на зиёда аз 200 аломат бошад.', // TODO(native review)
  deck_callers_title: 'Зангандагон', // TODO(native review)
  deck_callers_empty: 'Ҳоло номе нест.', // TODO(native review)
  deck_callers_undo: 'Баргардонидан', // TODO(native review)
  deck_callers_edit: 'Тағйир додан', // TODO(native review)
  deck_callers_snooze_until: 'Ба таъхир гузошта шуд то {time}', // TODO(native review)
  deck_callers_snooze_ended: 'Таъхир тамом шуд', // TODO(native review)
  deck_callers_greeting_set: 'Саломи шахсӣ гузошта шудааст', // TODO(native review)

  // Settings (R14, R3.8).
  deck_settings_title: 'Танзимот', // TODO(native review)
  deck_settings_lang: 'Забони шумо', // TODO(native review)
  deck_settings_default_rule: 'Қоидаи пешфарз барои ҳама', // TODO(native review)
  deck_settings_haunt: 'Саргардон карданро иҷозат додан', // TODO(native review)
  deck_settings_quiet: 'Соатҳои оромӣ', // TODO(native review)
  deck_settings_quiet_start: 'Оғози соатҳои оромӣ (СС:ДД)', // TODO(native review)
  deck_settings_quiet_end: 'Анҷоми соатҳои оромӣ (СС:ДД)', // TODO(native review)
  deck_settings_timezone: 'Минтақаи вақт', // TODO(native review)
  deck_settings_country: 'Кишвари пешфарз', // TODO(native review)
  deck_settings_retention: 'Паёмҳо пас аз {days} рӯз нест карда мешаванд.', // TODO(native review)
  deck_settings_quiet_note: 'Паёмҳое, ки дар соатҳои оромӣ қабул шудаанд, ғайрифаврӣ қайд мешаванд.', // TODO(native review)
  deck_settings_haunt_note:
    'Саргардон кардан танҳо ҳангоми боварии баланд ба қаллобӣ ё вақте оғоз мешавад, ки шумо «Саргардон кардани занганда»-ро пахш кунед.', // TODO(native review)
  deck_settings_save: 'Нигоҳ доштани танзимот', // TODO(native review)
  deck_settings_saved: 'Танзимот нигоҳ дошта шуд.', // TODO(native review)
  deck_settings_err_time: 'Шакли СС:ДД-ро истифода баред, масалан, 22:00.', // TODO(native review)
  deck_settings_err_timezone: 'Минтақаи вақтро ворид кунед.', // TODO(native review)
  deck_settings_invalid: 'Танзимот қабул нашуд. Қиматҳоро санҷед ва боз кӯшиш кунед.', // TODO(native review)
  deck_erase_all: 'Пок кардани ҳамаи лентаҳо', // TODO(native review)
  deck_erase_all_word: 'ПОК', // TODO(native review)
  deck_erase_all_prompt: 'Барои пок кардани ҳамаи паёмҳо {word}-ро нависед.', // TODO(native review)
  deck_erase_all_confirm: 'Пок кардани ҳамаи лентаҳо', // TODO(native review)

  // Check a message (R11).
  deck_check_title: 'Санҷидани паём', // TODO(native review)
  deck_check_label: 'Паёми СМС ё паёмрасонро гузоред', // TODO(native review)
  deck_check_count: '{count} аз {max}', // TODO(native review)
  deck_check_button: 'Санҷидан', // TODO(native review)
  deck_check_pending: 'Месанҷам.', // TODO(native review)
  deck_check_err_empty: 'Аввал паёмро гузоред.', // TODO(native review)
  deck_check_err_too_long: 'Паём хеле дароз аст.', // TODO(native review)
  deck_check_invalid: 'Паём қабул нашуд. Матнро санҷед ва боз кӯшиш кунед.', // TODO(native review)

  // Error lines (R15). The server message is never shown.
  deck_error_network: 'Бо автоҷавобдиҳанда пайваст шудан имкон нест.', // TODO(native review)
  deck_error_internal: 'Дар дохили автоҷавобдиҳанда хатогӣ шуд. Лутфан, боз кӯшиш кунед.', // TODO(native review)
  deck_error_rate_limited: 'Дархостҳо хеле зиёданд. Лутфан, {seconds} сония интизор шавед.', // TODO(native review)
  deck_error_ai_unavailable: 'Лентаи имрӯза тамом шуд. Пас аз {seconds} сония боз кӯшиш кунед.', // TODO(native review)
  deck_error_invalid_input: 'Ин қабул нашуд. Санҷед ва боз кӯшиш кунед.', // TODO(native review)
  deck_error_unauthorized: 'Лутфан, ПИН-ро аз нав ворид кунед.', // TODO(native review)
  deck_error_forbidden: 'Ин иҷозат нест.', // TODO(native review)
  deck_error_not_found: 'Ин паём дар лента дигар нест.', // TODO(native review)
  deck_error_not_live: 'Занг аллакай тамом шудааст', // TODO(native review)
  deck_error_busy: 'Автоҷавобдиҳанда банд аст. Лутфан, баъди як лаҳза боз кӯшиш кунед.', // TODO(native review)
  deck_error_stale: 'Ҳангоми дидани шумо маълумот тағйир ёфт. Лента нав шуд.', // TODO(native review)
  deck_error_setup_closed: 'Танзимоти аввалия аллакай баста шудааст.', // TODO(native review)
};
