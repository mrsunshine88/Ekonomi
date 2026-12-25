export function getReminderTargetMonthId(nowDate) {
  const year = nowDate.getUTCFullYear();
  const monthIndex = nowDate.getUTCMonth();
  const day = nowDate.getUTCDate();
  const targetIndex = day >= 20 ? monthIndex + 1 : monthIndex;
  const targetYear = year + Math.floor(targetIndex / 12);
  const targetMonth = (targetIndex % 12) + 1;
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
}

export function getDispatchDateIso(nowDate) {
  const year = nowDate.getUTCFullYear();
  const month = String(nowDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(nowDate.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getMatchingReminderDays(nowDate) {
  const year = nowDate.getUTCFullYear();
  const monthIndex = nowDate.getUTCMonth();
  const day = nowDate.getUTCDate();
  const lastDayOfMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

  if (day === lastDayOfMonth) {
    return Array.from({ length: 31 - day + 1 }, (_, idx) => day + idx);
  }
  return [day];
}

export function filterEligibleReminderHouseholds(households) {
  if (!Array.isArray(households)) {
    return [];
  }
  return households.filter(
    (hh) => Boolean(hh && hh.household_id) && hh.enable_management_buttons !== false
  );
}

export function chunkItems(items, chunkSize) {
  if (!Array.isArray(items) || chunkSize <= 0) {
    return [];
  }
  const chunkCount = Math.ceil(items.length / chunkSize);
  return Array.from({ length: chunkCount }, (_, idx) =>
    items.slice(idx * chunkSize, (idx + 1) * chunkSize)
  );
}

export function buildReminderPushPayload() {
  return JSON.stringify({
    title: 'Dags att fixa ekonomin! 💸',
    body: 'Ni har obetalda eller ohanterade gemensamma räkningar för denna månad.',
    icon: '/icon-192x192.png',
    badge: '/icon-192x192.png',
    tag: 'bill-reminder',
    url: '/',
    data: { url: '/' },
  });
}
