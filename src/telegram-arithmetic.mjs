// Evaluate bounded integer expressions without invoking a shell or a model.
// A strict request grammar prevents prose or attachment text becoming operands.
const DIGITS = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const normalize = value => String(value ?? '')
  .replace(/[٠-٩]/gu, digit => String(DIGITS.indexOf(digit)))
  .replace(/[۰-۹]/gu, digit => String(PERSIAN_DIGITS.indexOf(digit)))
  .replace(/×/gu, '*').replace(/−/gu, '-').trim();
const CALCULATION = /(?:احسب|كم\s+ناتج|calculate|what is)\s+([0-9]+(?:\s*[+*-]\s*[0-9]+){1,7})\s*(?:[؟?!.]|\s*$)/iu;
const EXACT_NUMBER = /(?:أجب\s+(?:برقم|بالعدد|بالنتيجة)\s+فقط|(?:answer|reply)(?:\s+with)?\s+(?:the\s+)?(?:number|result)\s+only)/iu;

function evaluate(expression) {
  const terms = expression.replace(/\s+/gu, '').split(/([+*-])/u);
  if (terms.some((term, i) => i % 2 === 0 && !/^\d{1,9}$/u.test(term))) return null;
  let subtotal = BigInt(terms[0]);
  let total = 0n;
  let sign = 1n;
  for (let i = 1; i < terms.length; i += 2) {
    const operand = BigInt(terms[i + 1]);
    if (terms[i] === '*') {
      subtotal *= operand;
    } else {
      total += sign * subtotal;
      sign = terms[i] === '-' ? -1n : 1n;
      subtotal = operand;
    }
  }
  const result = total + sign * subtotal;
  return result >= -9_007_199_254_740_991n && result <= 9_007_199_254_740_991n ? result : null;
}

export function solveTelegramExactArithmetic(prompt, recentTurns = []) {
  const text = normalize(prompt);
  if (text.length > 450 || text.includes('\n')) return null;
  // Only exact-output standalone tasks are eligible. An invoice, an unknown
  // operator, or a request for explanation belongs to the normal route.
  const label = text.match(/أجب\s+(?:فقط\s+)?(?:بهذا الشكل|بصيغة)\s*:?\s*([A-Za-z0-9-]{1,24})\s*:\s*(?:العدد|الرقم)(?:\s+فقط)?[.!]?$/iu)?.[1];
  if (!label && !EXACT_NUMBER.test(text)) return null;
  const explicit = text.match(/^(?:اختبار(?:\s+(?:[A-Za-z0-9-]{1,24}\s+)?(?:مستقل|بسيط)|\s+[A-Za-z0-9-]{1,24})?\s*:\s*)?/iu)?.[0] ?? '';
  const task = text.slice(explicit.length);
  const direct = CALCULATION.exec(task);
  if (direct?.index === 0) {
    const rest = task.slice(direct[0].length).trim();
    if (!/^(?:أجب|answer|reply)\b/iu.test(rest) && !rest.startsWith('أجب')) return null;
    if (/\b(?:and|then|plus|minus)\b|ثم|خصم|شحن|توصيل/iu.test(rest)) return null;
    const result = evaluate(direct[1]);
    return result === null ? null : (label ? label + ': ' : '') + result.toString();
  }
  if (label || !/^((?:اعتمد على إجابتك السابقة:\s*)?اطرح(?:\s+منها)?\s+\d{1,9}(?:\s+من الناتج)?)[.!، ]+(?:و?أجب)\s+(?:برقم|بالعدد|بالنتيجة)\s+فقط[.!]?$/u.test(task)) return null;
  const turns = recentTurns.slice(-3);
  if (turns.at(-1)?.role === 'user' && normalize(turns.at(-1).content) === text) turns.pop();
  const [previous, answer] = turns.slice(-2);
  if (previous?.role !== 'user' || answer?.role !== 'assistant') return null;
  const priorExpression = normalize(previous.content).match(CALCULATION)?.[1];
  const priorValue = priorExpression ? evaluate(priorExpression) : null;
  if (priorValue === null || !normalize(answer.content).match(/-?\d+/gu)?.includes(priorValue.toString())) return null;
  const subtract = task.match(/\d{1,9}/u)[0];
  const diff = priorValue - BigInt(subtract);
  return diff >= -9_007_199_254_740_991n && diff <= 9_007_199_254_740_991n ? diff.toString() : null;
}

// Recognize a complete two-line invoice, not isolated amounts from general
// prose. Returns null for unsupported operations (returns, taxes, etc.).
const INVOICE = /^(?:اختبار[^:\n]{0,60}:\s*)?(?:فاتورة فيها\s+)?(\d{1,5})\s+قطع(?:ة)?\s+بسعر\s+(\d{1,7}(?:\.\d{1,2})?)(?:\s+للقطعة)?\s*و\s*(\d{1,5})\s+قطع(?:ة)?\s+بسعر\s+(\d{1,7}(?:\.\d{1,2})?)(?:\s+للقطعة)?[.،]\s*(?:[يت]ُ?طبق\s+)?خصم\s+(\d{1,3})%\s+على المجموع\s+ثم\s+(?:تُ?ضاف\s+)?رسوم توصيل\s+(\d{1,7}(?:\.\d{1,2})?)\.\s*(.*)$/u;

function cents(text) {
  const [whole, fraction = ''] = text.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

function readInvoice(text) {
  const invoice = INVOICE.exec(text);
  if (!invoice) return null;
  const [, qty1, price1, qty2, price2, rate, ship, format] = invoice;
  const subtotal = Number(qty1) * cents(price1) + Number(qty2) * cents(price2);
  const shipping = cents(ship);
  if (!Number.isSafeInteger(subtotal * 100) || Number(rate) > 100) return null;
  return { subtotal, shipping, rate: Number(rate), format };
}

function invoiceTotals(invoice, rate) {
  if (rate > 100 || (invoice.subtotal * rate) % 100 !== 0) return null;
  const discount = invoice.subtotal * rate / 100;
  return { subtotal: invoice.subtotal / 100, discount: discount / 100, final: (invoice.subtotal - discount + invoice.shipping) / 100 };
}

export function solveTelegramInvoice(prompt, recentTurns = []) {
  const text = normalize(prompt);
  if (text.length > 600 || text.includes('\n')) return null;
  const invoice = readInvoice(text);
  if (invoice) {
    const totals = invoiceTotals(invoice, invoice.rate);
    if (!totals) return null;
    if (/^ما المبلغ النهائي[؟?]\s*أجب برقم فقط[.!]?$/u.test(invoice.format)) return String(totals.final);
    if (/^أرجع JSON (?:صالحًا )?فقط بالمفاتيح subtotal و\s*discount و\s*final(?:،\s*وقيم رقمية دون نص إضافي)?[.!]?$/iu.test(invoice.format)) {
      return JSON.stringify(totals);
    }
    return null;
  }
  const change = /^في الفاتورة السابقة فقط،\s*غيّر الخصم إلى (\d{1,3})% واترك باقي البنود كما هي\.\s*أرجع المبلغ النهائي فقط[.!]?$/u.exec(text);
  if (!change) return null;
  const turns = recentTurns.slice(-3);
  if (turns.at(-1)?.role === 'user' && normalize(turns.at(-1).content) === text) turns.pop();
  const [previous, answer] = turns.slice(-2);
  if (previous?.role !== 'user' || answer?.role !== 'assistant') return null;
  const priorInvoice = readInvoice(normalize(previous.content));
  const totals = priorInvoice && invoiceTotals(priorInvoice, Number(change[1]));
  return totals ? String(totals.final) : null;
}
