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
};
