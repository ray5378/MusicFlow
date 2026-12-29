// ==================== 5 段 cron 解析(零依赖,分钟粒度) ====================
//
// 用于插件定时调度(P2-1 manifest.jobs 静态 job 与插件 config 驱动的
// syncCronExpr 自定义 cron,两路共用同一解析/匹配语义)。
// 只支持标准 5 段「分 时 日 月 周」,服务器本地时区,不引第三方依赖:
//   - 字段语法:`*`、`*/n`、`a`、`a-b`、`a-b/n`、`a/n`(a..上限 步长 n)、逗号列表;
//   - 值域:分 0-59、时 0-23、日 1-31、月 1-12、周 0-7(0 与 7 都表示周日);
//   - 不支持 `?`/`L`/`W`/`#`/英文名称别名等非标准扩展,出现即判非法;
//   - 日(DOM)与周(DOW)同时受限(都不以 `*` 开头)时取「或」语义(与 Vixie cron 一致);
//   - 分辨率 1 分钟:同一分钟内只触发一次;时间判定全部基于本地时间 Date。

export interface CronSpec {
  /** 分钟 0..59(升序) */
  minutes: number[];
  /** 小时 0..23(升序) */
  hours: number[];
  /** 日 1..31(升序) */
  days: number[];
  /** 月 1..12(升序) */
  months: number[];
  /** 周 0..6(升序,0=周日) */
  weekdays: number[];
  /** DOM 字段是否以 `*` 开头(决定 DOM/DOW 同时受限时的与/或语义) */
  domStar: boolean;
  /** DOW 字段是否以 `*` 开头 */
  dowStar: boolean;
}

const FIELD_META: Array<{ name: string; lo: number; hi: number }> = [
  { name: "分", lo: 0, hi: 59 },
  { name: "时", lo: 0, hi: 23 },
  { name: "日", lo: 1, hi: 31 },
  { name: "月", lo: 1, hi: 12 },
  { name: "周", lo: 0, hi: 7 },
];

interface FieldResult {
  values: number[];
  err?: string;
}

function parseField(raw: string, lo: number, hi: number, name: string, isDow: boolean): FieldResult {
  const out = new Set<number>();
  const parts = raw.split(",");
  if (parts.length === 0) return { values: [], err: `${name}字段为空` };
  for (const part of parts) {
    if (!part) return { values: [], err: `${name}字段存在空项` };
    const seg = part.split("/");
    if (seg.length > 2) return { values: [], err: `${name}字段步长语法非法: ${part}` };
    const base = seg[0];
    let step = 1;
    if (seg.length === 2) {
      if (!/^\d+$/.test(seg[1])) return { values: [], err: `${name}字段步长非法: ${part}` };
      step = Number(seg[1]);
      if (!Number.isInteger(step) || step <= 0) return { values: [], err: `${name}字段步长必须为正整数: ${part}` };
    }
    let a: number;
    let b: number;
    if (base === "*") {
      a = lo;
      b = hi;
    } else if (/^\d+$/.test(base)) {
      a = Number(base);
      if (a < lo || a > hi) return { values: [], err: `${name}字段取值越界(${lo}-${hi}): ${part}` };
      // `a/n` 语义:a 起到上限、步长 n;无步长时就是单值
      b = seg.length === 2 ? hi : a;
    } else if (/^\d+-\d+$/.test(base)) {
      const [sa, sb] = base.split("-");
      a = Number(sa);
      b = Number(sb);
      if (a < lo || a > hi || b < lo || b > hi) return { values: [], err: `${name}字段取值越界(${lo}-${hi}): ${part}` };
      if (a > b) return { values: [], err: `${name}字段区间起止倒置: ${part}` };
    } else {
      return { values: [], err: `${name}字段语法非法(仅支持数字、*、-、/、,): ${part}` };
    }
    for (let v = a; v <= b; v += step) {
      // 周字段 7 与 0 等价(周日)
      out.add(isDow && v === 7 ? 0 : v);
    }
  }
  return { values: [...out].sort((x, y) => x - y) };
}

/** 解析 5 段 cron 表达式;非法返回 { error }(中文原因)。 */
export function parseCronDetailed(expr: string): { spec?: CronSpec; error?: string } {
  if (typeof expr !== "string" || !expr.trim()) return { error: "cron 表达式为空" };
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return { error: `cron 必须是 5 段(分 时 日 月 周),当前 ${fields.length} 段` };
  const parsed: number[][] = [];
  for (let i = 0; i < 5; i++) {
    const raw = fields[i];
    if (/[?LW#]/.test(raw) || /[A-Za-z]/.test(raw)) {
      return { error: `第 ${i + 1} 段(${FIELD_META[i].name})不支持名称/扩展通配符(仅支持数字、*、-、/、,)` };
    }
    const r = parseField(raw, FIELD_META[i].lo, FIELD_META[i].hi, FIELD_META[i].name, i === 4);
    if (r.err) return { error: `第 ${i + 1} 段(${FIELD_META[i].name}): ${r.err}` };
    parsed.push(r.values);
  }
  return {
    spec: {
      minutes: parsed[0],
      hours: parsed[1],
      days: parsed[2],
      months: parsed[3],
      weekdays: parsed[4],
      domStar: fields[2].startsWith("*"),
      dowStar: fields[4].startsWith("*"),
    },
  };
}

/** 校验 cron 表达式;合法返回 null,非法返回中文原因。 */
export function validateCron(expr: string): string | null {
  return parseCronDetailed(expr).error ?? null;
}

/** 解析 cron 表达式;非法返回 null。 */
export function parseCron(expr: string): CronSpec | null {
  return parseCronDetailed(expr).spec ?? null;
}

/** 该日期(只看年月日 + 星期)是否满足 cron 的日/月匹配。 */
export function cronMatchesDay(spec: CronSpec, d: Date): boolean {
  if (!spec.months.includes(d.getMonth() + 1)) return false;
  const domHit = spec.days.includes(d.getDate());
  const dowHit = spec.weekdays.includes(d.getDay());
  if (spec.domStar && spec.dowStar) return true;
  if (spec.domStar) return dowHit;
  if (spec.dowStar) return domHit;
  // 日与周同时受限:任一命中即可(Vixie cron 口径)
  return domHit || dowHit;
}

/** 该时刻(分钟粒度)是否命中 cron。 */
export function cronMatches(spec: CronSpec, d: Date): boolean {
  if (!cronMatchesDay(spec, d)) return false;
  return spec.hours.includes(d.getHours()) && spec.minutes.includes(d.getMinutes());
}

/**
 * 判断开区间 (fromMs, toMs] 内是否存在至少一个命中的分钟点。
 * 供调度器判断「上一次 tick 到本次 tick 之间是否跨过 cron 触发时刻」。
 */
export function hasCronMatchBetween(spec: CronSpec, fromMs: number, toMs: number): boolean {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return false;
  const day = new Date(fromMs);
  day.setHours(0, 0, 0, 0);
  const end = new Date(toMs);
  end.setHours(0, 0, 0, 0);
  // 防御上限:极端 fromMs(如 0)时最多向后扫 1500 天(>4 年),正常调度器只会有分钟级间隔
  let guard = 0;
  while (day.getTime() <= end.getTime() && guard++ < 1500) {
    if (cronMatchesDay(spec, day)) {
      const y = day.getFullYear();
      const mo = day.getMonth();
      const da = day.getDate();
      for (const h of spec.hours) {
        // 该小时整点已晚于 toMs → 当日后续小时更晚,结束当日
        if (new Date(y, mo, da, h, 0, 0, 0).getTime() > toMs) break;
        for (const m of spec.minutes) {
          const ts = new Date(y, mo, da, h, m, 0, 0).getTime();
          if (ts > toMs) break;
          if (ts > fromMs) return true;
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return false;
}
