/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/page-list.js
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Adapt the upstream web/page-list.js date helpers to the timeline and project cards in JST.
 */
function createJstDates() {
  // ── JST dates: one implementation so date groups never shift between devices ──
  // Formatters are costly to construct and every list row formats dates, so build each once.
  const JST_DAY_PARTS = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric',
  });
  const JST_DATE_TIME = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const JST_HOUR_MINUTE = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const JST_WEEKDAY = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', weekday: 'short' });
  const JST_DAY_LABEL = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short',
  });

  const jstDate = (value) => {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    const parts = JST_DAY_PARTS.formatToParts(d);
    const get = (type) => Number(parts.find((part) => part.type === type)?.value);
    return { year: get('year'), month: get('month'), day: get('day') };
  };
  const dayNumber = ({ year, month, day }) => Date.UTC(year, month - 1, day) / 86400000;

  /** Date group label for the list (today, yesterday, this week, ... month). Weeks start on Monday. */
  function dateGroup(iso, today) {
    const date = jstDate(iso);
    if (!date || !today) return '日付不明';

    const daysAgo = dayNumber(today) - dayNumber(date);
    if (daysAgo <= 0) return '今日';
    if (daysAgo === 1) return '昨日';

    const daysSinceMonday = (new Date(dayNumber(today) * 86400000).getUTCDay() + 6) % 7;
    if (daysAgo <= daysSinceMonday) return '今週';
    if (daysAgo <= daysSinceMonday + 7) return '先週';
    if (date.year === today.year && date.month === today.month) return '今月';

    const lastMonth = today.month === 1
      ? { year: today.year - 1, month: 12 }
      : { year: today.year, month: today.month - 1 };
    if (date.year === lastMonth.year && date.month === lastMonth.month) return '先月';
    return date.year === today.year ? `${date.month}月` : `${date.year}年${date.month}月`;
  }

  function fmtDateTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return JST_DATE_TIME.format(date);
  }

  /** Project cards have no date heading, so spell out today and dates in previous years. */
  function shortTime(iso, today, { projectFocus, byProject }) {
    const date = jstDate(iso);
    if (!date || !today) return '';
    const daysAgo = dayNumber(today) - dayNumber(date);
    if (projectFocus) return JST_HOUR_MINUTE.format(new Date(iso));
    if (daysAgo >= 7) return date.year === today.year
      ? `${date.month}/${date.day}` : `${date.year}/${date.month}/${date.day}`;
    const at = new Date(iso);
    const hm = JST_HOUR_MINUTE.format(at);
    if (daysAgo <= 0) return byProject ? `今日 ${hm}` : hm;
    if (daysAgo === 1) return byProject ? `昨日 ${hm}` : hm;
    return `${JST_WEEKDAY.format(at)}曜 ${hm}`;
  }

  const dayLabel = (iso) => JST_DAY_LABEL.format(new Date(iso));
  return { jstDate, dayNumber, dateGroup, dayLabel, fmtDateTime, shortTime };
}
