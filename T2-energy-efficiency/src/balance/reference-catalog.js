// Reference definition language (KF-T2-05 / DC-T2-03).
//
// Declarative JSON only: definitions are type-checked with exact rational unit
// algebra and evaluated through a closed AST. Nothing here is ever evaluated as
// JavaScript. This module holds the unit catalog, definition validation, the
// compiled catalog used by evaluation, and per-target value derivation.

import { parseJson } from '../db.js';
import {
  addDecimal, cmpDecimal, decimalToString, divDecimal, mulDecimal, parseDecimal, rational,
  requireInteger, requireIsoDate, requireKeys, requireNonEmptyString, subDecimal, validationError,
} from '../util.js';

// ---------------------------------------------------------------------------
// Unit and dimension catalog
// ---------------------------------------------------------------------------

// Canonical base dimensions. Unit factors convert an amount in that unit into
// canonical base units (metre, kilogram, second, kelvin, rouble, item).
const BASE_DIMS = ['L', 'M', 'T', 'K', 'RUB', 'COUNT'];

const UNITS = Object.freeze({
  m2: { dim: { L: 2 }, factor: rational(1n), label: 'м²' },
  m3: { dim: { L: 3 }, factor: rational(1n), label: 'м³' },
  kWh: { dim: { M: 1, L: 2, T: -2 }, factor: rational(3600000n), label: 'кВт·ч' },
  Gcal: { dim: { M: 1, L: 2, T: -2 }, factor: rational(4186800000n), label: 'Гкал' },
  kW: { dim: { M: 1, L: 2, T: -3 }, factor: rational(1000n), label: 'кВт' },
  h: { dim: { T: 1 }, factor: rational(3600n), label: 'ч' },
  day: { dim: { T: 1 }, factor: rational(86400n), label: 'сут' },
  RUB: { dim: { RUB: 1 }, factor: rational(1n), label: '₽' },
  person: { dim: { COUNT: 1 }, factor: rational(1n), label: 'чел.' },
  count: { dim: { COUNT: 1 }, factor: rational(1n), label: 'шт.' },
  ratio: { dim: {}, factor: rational(1n), label: 'доля' },
  C: { dim: { K: 1 }, factor: rational(1n), label: '°C' },
  kWh_per_m2: { dim: { M: 1, T: -2 }, factor: rational(3600000n), label: 'кВт·ч/м²' },
  RUB_per_kWh: { dim: { RUB: 1, M: -1, L: -2, T: 2 }, factor: rational(1n, 3600000n), label: '₽/(кВт·ч)' },
});

const ROLE_CATALOG = Object.freeze([
  { role: 'NONE', label: 'Информационное поле', description: 'Хранится и выгружается, но не участвует в расчётах.' },
  { role: 'SPECIFIC_DENOMINATOR', label: 'Делитель удельной метрики', description: 'Числовой знаменатель удельного показателя; ноль даёт честный статус «нет базы расчёта».' },
  { role: 'COHORT_STRATIFIER', label: 'Стратификатор эталонной когорты', description: 'Разделяет сеть на сравнимые когорты; когорта меньше 5 объектов блокируется.' },
  { role: 'SUBTENANT_KW_LOAD', label: 'Паспортная мощность субарендатора', description: 'Мощность в кВт; базовая нагрузка за месяц = кВт × часы.' },
  { role: 'COMPLIANCE_DEADLINE', label: 'Контрольный срок с упреждением', description: 'Дата регламентного рубежа и напоминание за N дней.' },
  { role: 'RESOURCE_APPLICABILITY', label: 'Условие применимости ресурса', description: 'Признак применимости ресурса к объекту.' },
]);

const ROLE_RULES = Object.freeze({
  NONE: { scalars: ['text', 'number', 'date', 'boolean'], targets: ['facility', 'equipment'] },
  SPECIFIC_DENOMINATOR: { scalars: ['number'], targets: ['facility', 'equipment'] },
  COHORT_STRATIFIER: { scalars: ['boolean', 'number', 'text'], targets: ['facility'] },
  SUBTENANT_KW_LOAD: { scalars: ['number'], targets: ['facility', 'equipment'] },
  COMPLIANCE_DEADLINE: { scalars: ['date'], targets: ['facility', 'equipment'] },
  RESOURCE_APPLICABILITY: { scalars: ['boolean', 'text'], targets: ['facility', 'equipment'] },
});

const SCALARS = new Set(['text', 'number', 'date', 'boolean']);
const TARGETS = new Set(['facility', 'equipment']);
const RESOURCES = new Set(['electricity', 'heat', 'water', 'gas']);
const MIN_COHORT = 5;
const KEY_PATTERN = /^[a-z][a-z0-9_]{1,47}$/;
const BUILT_INS = Object.freeze({
  area_m2: { key: 'area_m2', scalar: 'number', unit: 'm2', role: 'NONE', builtIn: true },
  floors: { key: 'floors', scalar: 'number', unit: 'count', role: 'NONE', builtIn: true },
});
const MAX_NODES = 200;
const MAX_DEPTH = 20;
const MAX_EXPRESSION_TEXT = 20000;

function dimensionKey(dim) {
  return BASE_DIMS.filter((key) => dim[key]).map((key) => `${key}^${dim[key]}`).join('*') || 'dimensionless';
}

function addDims(a, b, sign = 1) {
  const out = {};
  for (const key of BASE_DIMS) {
    const value = (a[key] ?? 0) + sign * (b[key] ?? 0);
    if (value) out[key] = value;
  }
  return out;
}

function unitFor(name, field = 'unit') {
  if (typeof name !== 'string' || !Object.hasOwn(UNITS, name)) {
    throw validationError(field, `unsupported unit; expected one of ${Object.keys(UNITS).join(', ')}`);
  }
  return { name, ...UNITS[name] };
}

function sameDimension(a, b) {
  return dimensionKey(a) === dimensionKey(b);
}

// Exact round-half-up to a fixed number of decimal digits.
function roundDigits(value, digits) {
  const scale = 10n ** BigInt(digits);
  const scaled = value.num * scale;
  const sign = scaled < 0n ? -1n : 1n;
  const abs = scaled < 0n ? -scaled : scaled;
  const rounded = (2n * abs + value.den) / (2n * value.den);
  return rational(sign * rounded, scale);
}function validateConstraints(def) {
  const constraints = def.constraints ?? {};
  if (typeof constraints !== 'object' || Array.isArray(constraints)) throw validationError('definition.constraints', 'expected object');
  requireKeys(constraints, ['required', 'min', 'max', 'maxLength', 'allowedValues']);
  const out = {};
  if (constraints.required !== undefined) {
    if (typeof constraints.required !== 'boolean') throw validationError('definition.constraints.required', 'expected boolean');
    out.required = constraints.required;
  }
  if (constraints.maxLength !== undefined) {
    out.maxLength = requireInteger(constraints.maxLength, 'definition.constraints.maxLength', { min: 1, max: 2000 });
  }
  if (constraints.allowedValues !== undefined) {
    if (!Array.isArray(constraints.allowedValues) || !constraints.allowedValues.length || constraints.allowedValues.length > 50) {
      throw validationError('definition.constraints.allowedValues', 'expected 1..50 enumerated values');
    }
    const seen = new Set();
    out.allowedValues = constraints.allowedValues.map((value) => {
      requireNonEmptyString(value, 'definition.constraints.allowedValues', 200);
      if (seen.has(value)) throw validationError('definition.constraints.allowedValues', 'duplicate value');
      seen.add(value);
      return value;
    });
  }
  for (const bound of ['min', 'max']) {
    if (constraints[bound] === undefined) continue;
    out[bound] = decimalToString(parseDecimal(String(constraints[bound]), `definition.constraints.${bound}`));
  }
  if (out.min !== undefined && out.max !== undefined && cmpDecimal(parseDecimal(out.min), parseDecimal(out.max)) > 0) {
    throw validationError('definition.constraints', 'min must not exceed max');
  }
  if (def.scalar !== 'number' && (out.min !== undefined || out.max !== undefined)) {
    throw validationError('definition.constraints', 'min and max apply to number fields only');
  }
  if (def.scalar !== 'text' && out.allowedValues !== undefined) {
    throw validationError('definition.constraints.allowedValues', 'allowedValues applies to text fields only');
  }
  if (def.scalar !== 'text' && out.maxLength !== undefined) {
    throw validationError('definition.constraints.maxLength', 'maxLength applies to text fields only');
  }
  return out;
}

function validateRoleParams(def) {
  const params = def.roleParams ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) throw validationError('definition.roleParams', 'expected object');
  const out = {};
  if (def.role === 'SUBTENANT_KW_LOAD') {
    requireKeys(params, ['hoursPerMonth']);
    out.hoursPerMonth = params.hoursPerMonth === undefined ? 720
      : requireInteger(params.hoursPerMonth, 'definition.roleParams.hoursPerMonth', { min: 1, max: 8784 });
  } else if (def.role === 'COMPLIANCE_DEADLINE') {
    requireKeys(params, ['leadDays']);
    out.leadDays = params.leadDays === undefined ? 0
      : requireInteger(params.leadDays, 'definition.roleParams.leadDays', { min: 0, max: 365 });
  } else if (def.role === 'RESOURCE_APPLICABILITY') {
    requireKeys(params, ['resource']);
    if (!RESOURCES.has(params.resource)) throw validationError('definition.roleParams.resource', 'expected electricity, heat, water or gas');
    out.resource = params.resource;
  } else {
    requireKeys(params, []);
  }
  return out;
}

function inferExpression(node, resolve, state = { depth: 0, nodes: 0 }) {
  state.nodes += 1;
  state.depth += 1;
  try {
    if (state.nodes > MAX_NODES) throw validationError('definition.expression', 'expression exceeds node budget');
    if (state.depth > MAX_DEPTH) throw validationError('definition.expression', 'expression exceeds depth budget');
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw validationError('definition.expression', 'expected expression node');
    const op = node.op;
    const argsOf = (min, max) => {
      const args = node.args;
      if (!Array.isArray(args) || args.length < min || args.length > max) {
        throw validationError('definition.expression.args', `expected ${min}..${max} arguments`);
      }
      return args.map((arg) => inferExpression(arg, resolve, state));
    };
    const numberArg = (type) => {
      if (type.scalar !== 'number') throw validationError('definition.expression', 'numeric operand required');
      return type;
    };
    const booleanArg = (type) => {
      if (type.scalar !== 'boolean') throw validationError('definition.expression', 'boolean operand required');
      return type;
    };
    if (op === 'field') {
      requireKeys(node, ['op', 'key']);
      requireNonEmptyString(node.key, 'definition.expression.key', 48);
      const def = resolve(node.key);
      if (!def) throw validationError('definition.expression.key', `unknown field ${node.key}`);
      if (def.scalar === 'number') return { scalar: 'number', dim: unitFor(def.unit, `definition.${node.key}.unit`).dim, factor: unitFor(def.unit).factor };
      return { scalar: def.scalar, field: true };
    }
    if (op === 'const') {
      requireKeys(node, ['op', 'value', 'unit']);
      if (typeof node.value === 'boolean') {
        if (node.unit !== undefined) throw validationError('definition.expression.unit', 'boolean constant has no unit');
        return { scalar: 'boolean' };
      }
      if (typeof node.value !== 'string' && !Number.isInteger(node.value)) {
        throw validationError('definition.expression.value', 'numeric or boolean constant required');
      }
      const unit = unitFor(node.unit, 'definition.expression.unit');
      return { scalar: 'number', dim: unit.dim, factor: mulDecimal(parseDecimal(String(node.value), 'definition.expression.value'), unit.factor) };
    }
    if (['add', 'sub', 'min', 'max'].includes(op)) {
      requireKeys(node, ['op', 'args']);
      const types = argsOf(2, op === 'min' || op === 'max' ? 8 : 2).map(numberArg);
      if (types.some((type) => !sameDimension(type.dim, types[0].dim))) {
        throw validationError('definition.expression', `${op} requires compatible units`);
      }
      return { scalar: 'number', dim: types[0].dim, factor: types[0].factor };
    }
    if (op === 'mul') {
      requireKeys(node, ['op', 'args']);
      const types = argsOf(2, 4).map(numberArg);
      return types.reduce((acc, type) => ({ scalar: 'number', dim: addDims(acc.dim, type.dim), factor: mulDecimal(acc.factor, type.factor) }),
        { scalar: 'number', dim: {}, factor: rational(1n) });
    }
    if (op === 'div') {
      requireKeys(node, ['op', 'args']);
      const [left, right] = argsOf(2, 2).map(numberArg);
      if (right.factor.num === 0n) throw validationError('definition.expression', 'division by a zero constant');
      return { scalar: 'number', dim: addDims(left.dim, right.dim, -1), factor: divDecimal(left.factor, right.factor) };
    }
    if (op === 'neg' || op === 'abs') {
      requireKeys(node, ['op', 'arg']);
      return numberArg(inferExpression(node.arg, resolve, state));
    }
    if (op === 'round') {
      requireKeys(node, ['op', 'arg', 'digits', 'unit']);
      const type = numberArg(inferExpression(node.arg, resolve, state));
      requireInteger(node.digits, 'definition.expression.digits', { min: 0, max: 6 });
      const unit = unitFor(node.unit, 'definition.expression.unit');
      if (!sameDimension(type.dim, unit.dim)) throw validationError('definition.expression.unit', 'round unit must match the operand dimension');
      return type;
    }
    if (op === 'cmp') {
      requireKeys(node, ['op', 'cmp', 'args']);
      if (!['gt', 'gte', 'lt', 'lte', 'eq', 'ne'].includes(node.cmp)) throw validationError('definition.expression.cmp', 'unsupported comparison');
      const types = argsOf(2, 2).map(numberArg);
      if (!sameDimension(types[0].dim, types[1].dim)) throw validationError('definition.expression', 'comparison requires compatible units');
      return { scalar: 'boolean' };
    }
    if (op === 'and' || op === 'or') {
      requireKeys(node, ['op', 'args']);
      argsOf(2, 8).forEach(booleanArg);
      return { scalar: 'boolean' };
    }
    if (op === 'not') {
      requireKeys(node, ['op', 'arg']);
      booleanArg(inferExpression(node.arg, resolve, state));
      return { scalar: 'boolean' };
    }
    if (op === 'if') {
      requireKeys(node, ['op', 'cond', 'then', 'else']);
      booleanArg(inferExpression(node.cond, resolve, state));
      const left = inferExpression(node.then, resolve, state);
      const right = inferExpression(node.else, resolve, state);
      if (left.scalar !== right.scalar) throw validationError('definition.expression', 'if branches must share a scalar');
      if (left.scalar === 'number' && !sameDimension(left.dim, right.dim)) throw validationError('definition.expression', 'if branches must share units');
      return left;
    }
    if (op === 'is_set') {
      requireKeys(node, ['op', 'key']);
      requireNonEmptyString(node.key, 'definition.expression.key', 48);
      if (!resolve(node.key)) throw validationError('definition.expression.key', `unknown field ${node.key}`);
      return { scalar: 'boolean' };
    }
    if (op === 'coalesce') {
      requireKeys(node, ['op', 'args']);
      const types = argsOf(2, 8);
      if (types.some((type) => type.scalar !== types[0].scalar)) throw validationError('definition.expression', 'coalesce requires one scalar');
      if (types[0].scalar === 'number' && types.some((type) => !sameDimension(type.dim, types[0].dim))) {
        throw validationError('definition.expression', 'coalesce requires compatible units');
      }
      return types[0];
    }
    throw validationError('definition.expression.op', `unsupported operation ${String(op)}`);
  } finally {
    state.depth -= 1;
  }
}

function expressionFieldKeys(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.op === 'field' || node.op === 'is_set') { if (typeof node.key === 'string') out.add(node.key); }
  if (Array.isArray(node.args)) node.args.forEach((arg) => expressionFieldKeys(arg, out));
  for (const key of ['arg', 'cond', 'then', 'else']) if (node[key]) expressionFieldKeys(node[key], out);
  return out;
}

function validateDefinition(def, { kind, key, resolver }) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) throw validationError('definition', 'expected object');
  requireKeys(def, ['target', 'scalar', 'unit', 'role', 'roleParams', 'constraints', 'expression', 'description']);
  if (!TARGETS.has(def.target)) throw validationError('definition.target', 'expected facility or equipment');
  if (!SCALARS.has(def.scalar)) throw validationError('definition.scalar', 'expected text, number, date or boolean');
  if (!Object.hasOwn(ROLE_RULES, def.role)) throw validationError('definition.role', 'unsupported semantic role');
  if (def.description !== undefined && def.description !== null) requireNonEmptyString(def.description, 'definition.description', 500);
  if (def.unit !== undefined && def.unit !== null) unitFor(def.unit, 'definition.unit');
  if (def.scalar === 'number' && !def.unit) throw validationError('definition.unit', 'numeric definition requires a declared unit');
  if (def.scalar !== 'number' && def.unit) throw validationError('definition.unit', 'unit applies to numeric definitions only');
  const rule = ROLE_RULES[def.role];
  if (!rule.scalars.includes(def.scalar)) throw validationError('definition.role', `${def.role} does not accept ${def.scalar}`);
  if (!rule.targets.includes(def.target)) throw validationError('definition.role', `${def.role} does not apply to ${def.target}`);
  const constraints = validateConstraints(def);
  const roleParams = validateRoleParams(def);
  if (def.scalar === 'number') {
    const unit = unitFor(def.unit);
    if (def.role === 'SUBTENANT_KW_LOAD' && !sameDimension(unit.dim, UNITS.kW.dim)) {
      throw validationError('definition.unit', 'subtenant load requires a power unit such as kW');
    }
  }
  if (def.scalar === 'text' && def.role === 'COHORT_STRATIFIER' && !constraints.allowedValues) {
    throw validationError('definition.constraints.allowedValues', 'text stratifier requires an enumerated value list to prevent singleton cohorts');
  }
  if (def.scalar === 'text' && def.role === 'RESOURCE_APPLICABILITY') {
    const allowed = new Set(['applicable', 'not_applicable']);
    if (!constraints.allowedValues?.length || constraints.allowedValues.some((value) => !allowed.has(value))) {
      throw validationError('definition.constraints.allowedValues', 'resource applicability text must enumerate applicable/not_applicable');
    }
  }
  if (def.scalar === 'date' && def.role !== 'COMPLIANCE_DEADLINE' && def.role !== 'NONE') {
    throw validationError('definition.role', 'date fields support NONE or COMPLIANCE_DEADLINE');
  }
  let expression = null;
  if (kind === 'derived') {
    if (def.scalar !== 'number' && def.scalar !== 'boolean') throw validationError('definition.scalar', 'derived definitions are numeric or boolean');
    if (def.expression === undefined) throw validationError('definition.expression', 'derived definition requires an expression');
    const text = JSON.stringify(def.expression);
    if (text.length > MAX_EXPRESSION_TEXT) throw validationError('definition.expression', 'expression too large');
    if (def.role === 'COMPLIANCE_DEADLINE') throw validationError('definition.role', 'derived definitions cannot carry a date role');
    const resolve = (refKey) => (refKey === key ? null : resolver(refKey));
    const type = inferExpression(def.expression, resolve);
    if (type.scalar !== def.scalar) throw validationError('definition.expression', `expression yields ${type.scalar}, declared ${def.scalar}`);
    if (def.scalar === 'number') {
      const declared = unitFor(def.unit);
      if (!sameDimension(type.dim, declared.dim)) {
        throw validationError('definition.unit', `expression dimension ${dimensionKey(type.dim)} does not match ${def.unit}`);
      }
    }
    expression = def.expression;
  } else if (kind === 'field') {
    if (def.expression !== undefined && def.expression !== null) throw validationError('definition.expression', 'field definitions cannot carry an expression');
  } else {
    throw validationError('kind', 'expected field or derived');
  }
  return {
    target: def.target,
    scalar: def.scalar,
    unit: def.scalar === 'number' ? def.unit : null,
    role: def.role,
    roleParams,
    constraints,
    expression,
    description: def.description ?? null,
  };
}

function validateAssignedValue(definition, raw, unit) {
  if (definition.scalar !== 'number' && unit !== undefined && unit !== null) {
    throw validationError('unit', 'unit applies to numeric values only');
  }
  if (definition.scalar === 'boolean') {
    if (typeof raw !== 'boolean') throw validationError('value', 'expected boolean');
    return { scalar: 'boolean', value: raw, unit: null };
  }
  if (definition.scalar === 'date') {
    return { scalar: 'date', value: requireIsoDate(raw, 'value'), unit: null };
  }
  if (definition.scalar === 'text') {
    if (typeof raw !== 'string') throw validationError('value', 'expected text');
    const maxLength = definition.constraints?.maxLength ?? 500;
    if (raw.length > maxLength) throw validationError('value', `text exceeds ${maxLength} characters`);
    if (definition.constraints?.allowedValues && !definition.constraints.allowedValues.includes(raw)) {
      throw validationError('value', 'value is outside the enumerated set');
    }
    return { scalar: 'text', value: raw, unit: null };
  }
  let amount = parseDecimal(typeof raw === 'number' ? String(raw) : raw, 'value');
  const declared = unitFor(definition.unit);
  if (unit !== undefined && unit !== null) {
    const supplied = unitFor(unit, 'unit');
    if (!sameDimension(supplied.dim, declared.dim)) throw validationError('unit', 'unit is incompatible with the declared dimension');
    amount = divDecimal(mulDecimal(amount, supplied.factor), declared.factor);
  }
  const normalized = decimalToString(amount);
  if (definition.constraints?.min !== undefined && cmpDecimal(amount, parseDecimal(definition.constraints.min)) < 0) {
    throw validationError('value', `value is below ${definition.constraints.min}`);
  }
  if (definition.constraints?.max !== undefined && cmpDecimal(amount, parseDecimal(definition.constraints.max)) > 0) {
    throw validationError('value', `value exceeds ${definition.constraints.max}`);
  }
  return { scalar: 'number', value: normalized, unit: definition.unit };
}
// ---------------------------------------------------------------------------
// Compiled catalog
// ---------------------------------------------------------------------------

export function definitionOf(row) {
  return parseJson(row.definition_json, {});
}

function topologicalDerived(entries) {
  const byKey = new Map(entries.filter((entry) => entry.kind === 'derived').map((entry) => [entry.key, entry]));
  const order = [];
  const state = new Map();
  const visit = (key, trail) => {
    const mark = state.get(key);
    if (mark === 'done') return;
    if (mark === 'visiting') throw validationError('definition.expression', `cyclic derived definitions: ${[...trail, key].join(' -> ')}`);
    state.set(key, 'visiting');
    const entry = byKey.get(key);
    if (entry) {
      for (const ref of [...expressionFieldKeys(entry.definition.expression)].sort()) {
        if (byKey.has(ref)) visit(ref, [...trail, key]);
      }
    }
    state.set(key, 'done');
    order.push(key);
  };
  for (const key of byKey.keys()) visit(key, []);
  return order;
}

// Parse and index a catalog once per evaluation. Per-target work then costs
// O(keys) with no JSON parsing, unit resolution or dependency sorting.
export function compileCatalog(catalog) {
  const entries = [...catalog.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, row]) => {
    const definition = definitionOf(row);
    const numeric = definition.scalar === 'number';
    const unit = numeric ? unitFor(definition.unit, `catalog.${key}.unit`) : null;
    return {
      key, row, definition, kind: row.kind, label: row.label, scalar: definition.scalar,
      unit: numeric ? definition.unit : null, dim: unit?.dim ?? null, factor: unit?.factor ?? null,
      role: definition.role, roleParams: definition.roleParams ?? {}, constraints: definition.constraints ?? {},
      versionId: row.id, version: row.version,
      effectiveFrom: row.effective_from, effectiveTo: row.effective_to_effective ?? null,
      description: definition.description ?? null,
    };
  });
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const derivedOrder = topologicalDerived(entries);
  return {
    entries,
    byKey,
    descriptor: entries.map((entry) => ({
      key: entry.key, versionId: entry.versionId, version: entry.version, kind: entry.kind, label: entry.label,
      target: entry.definition.target, scalar: entry.scalar, unit: entry.unit,
      role: entry.role, roleParams: entry.roleParams, constraints: entry.constraints,
      effectiveFrom: entry.effectiveFrom, effectiveTo: entry.effectiveTo,
      definition: entry.definition,
    })),
    fieldEntries: entries.filter((entry) => entry.kind === 'field'),
    derivedEntries: derivedOrder.map((key) => byKey.get(key)),
    derivedOrder,
    facilityEntries: entries.filter((entry) => entry.definition.target === 'facility'),
    equipmentEntries: entries.filter((entry) => entry.definition.target === 'equipment'),
  };
}

export function catalogDescriptor(catalog) {
  return [...catalog.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, row]) => {
    const definition = definitionOf(row);
    return {
      key, versionId: row.id, version: row.version, kind: row.kind, label: row.label,
      target: definition.target, scalar: definition.scalar, unit: definition.unit ?? null,
      role: definition.role, roleParams: definition.roleParams ?? {}, constraints: definition.constraints ?? {},
      effectiveFrom: row.effective_from, effectiveTo: row.effective_to_effective ?? null,
      definition,
    };
  });
}
function missing(reason = 'value is not recorded') {
  return { status: 'missing', reason };
}

function noBasis(reason = 'division by zero') {
  return { status: 'no_basis', reason };
}

function evaluateNode(node, env, state = { depth: 0, nodes: 0 }) {
  state.nodes += 1;
  state.depth += 1;
  try {
    if (state.nodes > MAX_NODES || state.depth > MAX_DEPTH) return { status: 'invalid', reason: 'expression budget exceeded' };
    const op = node.op;
    if (op === 'field') {
      const entry = env(node.key);
      if (!entry || entry.status !== 'ok') return entry ?? missing();
      return { status: 'ok', scalar: entry.scalar, value: entry.value, dim: entry.dim, factor: entry.factor };
    }
    if (op === 'const') {
      if (typeof node.value === 'boolean') return { status: 'ok', scalar: 'boolean', value: node.value };
      const unit = unitFor(node.unit);
      return { status: 'ok', scalar: 'number', value: mulDecimal(parseDecimal(String(node.value)), unit.factor), dim: unit.dim, factor: unit.factor };
    }
    const evalArgs = () => node.args.map((arg) => evaluateNode(arg, env, state));
    const settle = (results) => {
      for (const result of results) if (result.status !== 'ok') return result;
      return null;
    };
    if (op === 'add' || op === 'sub' || op === 'mul' || op === 'div' || op === 'min' || op === 'max') {
      const results = evalArgs();
      const failed = settle(results);
      if (failed) return failed;
      if (op === 'mul') {
        return results.reduce((acc, result) => ({
          status: 'ok', scalar: 'number', value: mulDecimal(acc.value, result.value),
          dim: addDims(acc.dim, result.dim), factor: mulDecimal(acc.factor, result.factor),
        }), { status: 'ok', scalar: 'number', value: rational(1n), dim: {}, factor: rational(1n) });
      }
      if (op === 'div') {
        const [left, right] = results;
        if (right.value.num === 0n) return noBasis();
        return {
          status: 'ok', scalar: 'number', value: divDecimal(left.value, right.value),
          dim: addDims(left.dim, right.dim, -1), factor: divDecimal(left.factor, right.factor),
        };
      }
      const converted = results.map((result) => result.value);
      let value = converted[0];
      for (const next of converted.slice(1)) {
        value = op === 'add' ? addDecimal(value, next)
          : op === 'sub' ? subDecimal(value, next)
            : op === 'min' ? (cmpDecimal(next, value) < 0 ? next : value)
              : (cmpDecimal(next, value) > 0 ? next : value);
      }
      return { status: 'ok', scalar: 'number', value, dim: results[0].dim, factor: results[0].factor };
    }
    if (op === 'neg' || op === 'abs') {
      const result = evaluateNode(node.arg, env, state);
      if (result.status !== 'ok') return result;
      const value = op === 'neg' ? rational(-result.value.num, result.value.den)
        : (result.value.num < 0n ? rational(-result.value.num, result.value.den) : result.value);
      return { ...result, value };
    }
    if (op === 'round') {
      const result = evaluateNode(node.arg, env, state);
      if (result.status !== 'ok') return result;
      const unit = unitFor(node.unit);
      const rounded = roundDigits(divDecimal(result.value, unit.factor), node.digits);
      return { ...result, value: mulDecimal(rounded, unit.factor) };
    }
    if (op === 'cmp') {
      const results = evalArgs();
      const failed = settle(results);
      if (failed) return failed;
      const order = cmpDecimal(results[0].value, results[1].value);
      const value = { gt: order > 0, gte: order >= 0, lt: order < 0, lte: order <= 0, eq: order === 0, ne: order !== 0 }[node.cmp];
      return { status: 'ok', scalar: 'boolean', value };
    }
    if (op === 'and' || op === 'or') {
      const results = evalArgs();
      const failed = settle(results);
      if (failed) return failed;
      return { status: 'ok', scalar: 'boolean', value: op === 'and' ? results.every((r) => r.value) : results.some((r) => r.value) };
    }
    if (op === 'not') {
      const result = evaluateNode(node.arg, env, state);
      if (result.status !== 'ok') return result;
      return { status: 'ok', scalar: 'boolean', value: !result.value };
    }
    if (op === 'if') {
      const cond = evaluateNode(node.cond, env, state);
      if (cond.status !== 'ok') return cond;
      return evaluateNode(cond.value ? node.then : node.else, env, state);
    }
    if (op === 'is_set') {
      const entry = env(node.key);
      return { status: 'ok', scalar: 'boolean', value: Boolean(entry && entry.status === 'ok') };
    }
    if (op === 'coalesce') {
      let last = missing();
      for (const arg of node.args) {
        const result = evaluateNode(arg, env, state);
        if (result.status === 'ok') return result;
        last = result;
      }
      return last;
    }
    return { status: 'invalid', reason: `unsupported operation ${String(op)}` };
  } finally {
    state.depth -= 1;
  }
}
function canonicalAmount(value) {
  if (typeof value === 'string') return parseDecimal(value);
  if (value && typeof value === 'object' && typeof value.num === 'bigint' && typeof value.den === 'bigint') return value;
  throw validationError('value', 'expected a decimal value');
}

function displayAmount(definition, canonical) {
  return decimalToString(divDecimal(canonical, unitFor(definition.unit).factor));
}

function roleOutputs(key, definition, value) {
  const role = definition.role;
  if (value.status !== 'ok') return { status: value.status, reason: value.reason };
  if (role === 'SPECIFIC_DENOMINATOR') {
    const canonical = canonicalAmount(value.value);
    if (canonical.num === 0n) return { status: 'no_basis', reason: 'zero denominator' };
    return { status: 'ok', value: displayAmount(definition, canonical), unit: definition.unit };
  }
  if (role === 'SUBTENANT_KW_LOAD') {
    const canonical = canonicalAmount(value.value);
    const hours = definition.roleParams?.hoursPerMonth ?? 720;
    return {
      status: 'ok',
      baseLoadKw: decimalToString(divDecimal(canonical, UNITS.kW.factor)),
      monthlyKwh: decimalToString(divDecimal(mulDecimal(canonical, rational(BigInt(hours))), UNITS.kW.factor)),
      hoursPerMonth: hours,
    };
  }
  if (role === 'COMPLIANCE_DEADLINE') {
    const leadDays = definition.roleParams?.leadDays ?? 0;
    const due = new Date(`${value.value}T00:00:00.000Z`);
    const reminder = new Date(due.getTime() - leadDays * 86400000);
    return { status: 'ok', dueDate: value.value, reminderDate: reminder.toISOString().slice(0, 10), leadDays };
  }
  if (role === 'RESOURCE_APPLICABILITY') {
    const applicable = value.scalar === 'boolean' ? value.value : value.value === 'applicable';
    return { status: 'ok', resource: definition.roleParams?.resource, applicable };
  }
  return null;
}
// Evaluate one target (facility or equipment) against a compiled catalog.
// Assignments and overrides arrive as plain values; the result carries every
// declared key, the typed role outputs and the derived cohort key.
export function buildTargetEvaluation(compiled, target, values, overrides) {
  const valueMap = new Map();
  const invalid = [];
  for (const [key, raw] of Object.entries(values ?? {})) valueMap.set(key, raw);
  for (const override of overrides ?? []) {
    if (override.key) {
      valueMap.set(override.key, { status: 'ok', value: override.value, unit: override.unit ?? null,
        assignmentId: null, versionId: null, override: true });
    }
  }
  for (const entry of compiled.fieldEntries) {
    const current = valueMap.get(entry.key);
    if (!current || current.status !== 'ok') continue;
    try {
      const checked = validateAssignedValue(entry.definition, current.value, current.unit ?? undefined);
      valueMap.set(entry.key, { ...current, value: checked.value, scalar: checked.scalar, unit: checked.unit });
    } catch (error) {
      invalid.push({ key: entry.key, reason: error.details?.reason ?? error.message, value: current.value });
      valueMap.set(entry.key, { status: 'invalid', reason: error.details?.reason ?? error.message });
    }
  }
  const derivedResults = new Map();
  const derivedCache = new Map();
  const evaluateDerived = (key) => {
    if (derivedCache.has(key)) return derivedCache.get(key);
    const entry = compiled.byKey.get(key);
    const raw = evaluateNode(entry.definition.expression, env);
    let result;
    if (raw.status !== 'ok') {
      result = raw;
    } else if (entry.scalar === 'boolean') {
      result = { status: 'ok', scalar: 'boolean', value: raw.value };
    } else {
      result = { status: 'ok', scalar: 'number', value: decimalToString(divDecimal(raw.value, entry.factor)), unit: entry.unit };
    }
    derivedCache.set(key, result);
    return result;
  };
  const env = (key) => {
    if (BUILT_INS[key]) {
      const built = BUILT_INS[key];
      const raw = target[built.key];
      if (raw === undefined || raw === null) return missing(`${key} is not configured`);
      const spec = unitFor(built.unit);
      return { status: 'ok', scalar: 'number', value: parseDecimal(String(raw)), dim: spec.dim, factor: spec.factor };
    }
    const entry = compiled.byKey.get(key);
    if (entry && entry.kind === 'field') {
      const current = valueMap.get(key);
      if (!current || current.status !== 'ok') return current ?? missing();
      if (entry.scalar === 'number') {
        return { status: 'ok', scalar: 'number', value: mulDecimal(parseDecimal(current.value), entry.factor),
          dim: entry.dim, factor: entry.factor };
      }
      return { status: 'ok', scalar: entry.scalar, value: current.value };
    }
    if (entry && entry.kind === 'derived') {
      const result = evaluateDerived(key);
      if (result.status !== 'ok') return result;
      if (entry.scalar === 'number') {
        return { status: 'ok', scalar: 'number', value: mulDecimal(parseDecimal(result.value), entry.factor),
          dim: entry.dim, factor: entry.factor };
      }
      return { status: 'ok', scalar: 'boolean', value: result.value };
    }
    return missing(`unknown field ${key}`);
  };
  for (const key of compiled.derivedOrder) derivedResults.set(key, evaluateDerived(key));
  const roles = { denominators: [], subtenants: [], compliance: [], applicability: [], derived: {}, descriptors: {} };
  const cohort = {};
  for (const entry of compiled.entries) {
    const value = entry.kind === 'derived' ? derivedResults.get(entry.key) : env(entry.key);
    if (entry.kind === 'derived' && value) roles.derived[entry.key] = value;
    const output = roleOutputs(entry.key, entry.definition, value);
    if (output) {
      if (entry.role === 'SPECIFIC_DENOMINATOR') roles.denominators.push({ key: entry.key, ...output });
      if (entry.role === 'SUBTENANT_KW_LOAD') roles.subtenants.push({ key: entry.key, ...output });
      if (entry.role === 'COMPLIANCE_DEADLINE') roles.compliance.push({ key: entry.key, ...output });
      if (entry.role === 'RESOURCE_APPLICABILITY') roles.applicability.push({ key: entry.key, ...output });
    }
    const display = !value || value.status !== 'ok' ? null
      : value.scalar === 'boolean' ? String(value.value)
        : value.scalar === 'number' ? displayAmount(entry.definition, canonicalAmount(value.value))
          : String(value.value);
    if (entry.role === 'COHORT_STRATIFIER') cohort[entry.key] = display;
    if (entry.role === 'NONE' && display !== null) roles.descriptors[entry.key] = display;
  }
  const valuesOut = {};
  for (const entry of compiled.entries) {
    if (entry.kind === 'derived') {
      const result = derivedResults.get(entry.key);
      valuesOut[entry.key] = result.status === 'ok'
        ? { status: 'ok', value: result.value, unit: entry.unit, versionId: entry.versionId }
        : { status: result.status, reason: result.reason ?? null, versionId: entry.versionId };
      continue;
    }
    const current = valueMap.get(entry.key);
    if (!current || current.status !== 'ok') {
      valuesOut[entry.key] = { status: current?.status ?? 'missing', reason: current?.reason ?? null, versionId: entry.versionId };
    } else {
      valuesOut[entry.key] = { status: 'ok', value: current.value, unit: current.unit ?? null,
        versionId: current.versionId ?? entry.versionId, assignmentId: current.assignmentId ?? null,
        override: current.override ?? false };
    }
  }
  const cohortKey = Object.keys(cohort).length
    ? Object.entries(cohort).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value ?? '∅'}`).join('|')
    : null;
  return { values: valuesOut, roles, cohort, cohortKey, invalid };
}

export { MIN_COHORT, ROLE_CATALOG, UNITS, BUILT_INS, KEY_PATTERN, dimensionKey, validateDefinition,
  validateAssignedValue };
