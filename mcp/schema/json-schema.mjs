/**
 * Fail-closed compiler for the JSON Schema 2020-12 subset used by this plugin.
 *
 * This is intentionally not a general JSON Schema implementation. Unsupported
 * keywords are compile errors so a schema can never advertise constraints that
 * the runtime silently ignores.
 */

const ALLOWED_KEYWORDS = new Set([
  '$schema',
  '$id',
  'title',
  'description',
  'default',
  'type',
  'enum',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
]);
const TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

const patternRegistry = new WeakMap();

/** @typedef {{instance_path:string,keyword:string,message:string}} SchemaValidationError */

/** @param {unknown} value */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value @param {string} path */
function assertSchema(value, path) {
  if (!isPlainObject(value)) throw new Error(`${path}: schema must be a plain object`);
  const schema = /** @type {Record<string,any>} */ (value);
  for (const keyword of Object.keys(schema)) {
    if (!ALLOWED_KEYWORDS.has(keyword)) throw new Error(`${path}: unsupported schema keyword: ${keyword}`);
  }
  if (typeof schema.type !== 'string' || !TYPES.has(schema.type)) {
    throw new Error(`${path}: type must be one supported string keyword`);
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    throw new Error(`${path}: enum must be a non-empty array`);
  }
  if (schema.enum !== undefined) {
    if (schema.type === 'object' || schema.type === 'array') {
      throw new Error(`${path}: enum is supported only for scalar schema types in the controlled subset`);
    }
    if (schema.enum.some(/** @param {unknown} member */ (member) => !matchesType(member, schema.type))) {
      throw new Error(`${path}: every enum member must match the declared type`);
    }
    if (new Set(schema.enum).size !== schema.enum.length) {
      throw new Error(`${path}: enum contains duplicate members`);
    }
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined && (!Number.isSafeInteger(schema[key]) || schema[key] < 0)) {
      throw new Error(`${path}: ${key} must be a non-negative safe integer`);
    }
  }
  for (const key of ['minimum', 'maximum']) {
    if (schema[key] !== undefined && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) {
      throw new Error(`${path}: ${key} must be finite`);
    }
  }
  if (schema.type === 'object') {
    if (!isPlainObject(schema.properties)) throw new Error(`${path}: object schema properties must be an object`);
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
      throw new Error(`${path}: additionalProperties must be boolean in the controlled subset`);
    }
    const properties = /** @type {Record<string,unknown>} */ (schema.properties);
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string')) {
        throw new Error(`${path}: required must be a string array`);
      }
      if (new Set(schema.required).size !== schema.required.length) throw new Error(`${path}: required contains duplicates`);
      for (const key of schema.required) {
        if (!(key in properties)) throw new Error(`${path}: required field is absent from properties: ${key}`);
      }
    }
    for (const [key, child] of Object.entries(properties)) assertSchema(child, `${path}.properties.${key}`);
  } else if (schema.properties !== undefined || schema.required !== undefined || schema.additionalProperties !== undefined) {
    throw new Error(`${path}: object-only keyword used with type ${schema.type}`);
  }
  if (schema.type === 'array') {
    if (!isPlainObject(schema.items)) throw new Error(`${path}: array schema requires one items schema`);
    assertSchema(schema.items, `${path}.items`);
  } else if (schema.items !== undefined || schema.minItems !== undefined || schema.maxItems !== undefined) {
    throw new Error(`${path}: array-only keyword used with type ${schema.type}`);
  }
  if (schema.type !== 'string' && (schema.minLength !== undefined || schema.maxLength !== undefined)) {
    throw new Error(`${path}: string-only length keyword used with type ${schema.type}`);
  }
  if (!['number', 'integer'].includes(schema.type) && (schema.minimum !== undefined || schema.maximum !== undefined)) {
    throw new Error(`${path}: numeric-only keyword used with type ${schema.type}`);
  }
  if (schema.minLength !== undefined && schema.maxLength !== undefined && schema.minLength > schema.maxLength) {
    throw new Error(`${path}: minLength exceeds maxLength`);
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') throw new Error(`${path}: pattern must be a string`);
    if (schema.type !== 'string') throw new Error(`${path}: pattern can only be used with string type`);
    try {
      patternRegistry.set(schema, new RegExp(schema.pattern));
    } catch {
      throw new Error(`${path}: pattern is not a valid regular expression`);
    }
  }
  if (schema.minItems !== undefined && schema.maxItems !== undefined && schema.minItems > schema.maxItems) {
    throw new Error(`${path}: minItems exceeds maxItems`);
  }
  if (schema.minimum !== undefined && schema.maximum !== undefined && schema.minimum > schema.maximum) {
    throw new Error(`${path}: minimum exceeds maximum`);
  }
}

/** @param {unknown} value @param {string} expected */
function matchesType(value, expected) {
  if (expected === 'null') return value === null;
  if (expected === 'object') return isPlainObject(value);
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'integer') return Number.isSafeInteger(value);
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === expected;
}

/** @param {SchemaValidationError[]} errors @param {string} instancePath @param {string} keyword @param {string} message */
function addError(errors, instancePath, keyword, message) {
  errors.push({ instance_path: instancePath, keyword, message });
}

/** @param {unknown} value @param {Record<string,any>} schema @param {string} path @param {SchemaValidationError[]} errors */
function validateNode(value, schema, path, errors) {
  if (!matchesType(value, schema.type)) {
    addError(errors, path, 'type', `must be ${schema.type}`);
    return;
  }
  if (schema.enum !== undefined && !schema.enum.some(/** @param {unknown} candidate */ (candidate) => Object.is(candidate, value))) {
    addError(errors, path, 'enum', 'must equal one allowed value');
  }
  if (schema.type === 'object') {
    const object = /** @type {Record<string,unknown>} */ (value);
    const properties = /** @type {Record<string,Record<string,any>>} */ (schema.properties);
    for (const key of schema.required ?? []) {
      if (!(key in object)) addError(errors, `${path}.${key}`, 'required', 'is required');
    }
    for (const [key, child] of Object.entries(object)) {
      if (!(key in properties)) {
        if (schema.additionalProperties === false) addError(errors, `${path}.${key}`, 'additionalProperties', 'is not allowed');
      } else {
        validateNode(child, /** @type {Record<string,any>} */ (properties[key]), `${path}.${key}`, errors);
      }
    }
  } else if (schema.type === 'array') {
    const array = /** @type {unknown[]} */ (value);
    if (schema.minItems !== undefined && array.length < schema.minItems) addError(errors, path, 'minItems', `must contain at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && array.length > schema.maxItems) addError(errors, path, 'maxItems', `must contain at most ${schema.maxItems} items`);
    for (let index = 0; index < array.length; index += 1) validateNode(array[index], schema.items, `${path}[${index}]`, errors);
  } else if (schema.type === 'string') {
    const str = /** @type {string} */ (value);
    const length = [...str].length;
    if (schema.minLength !== undefined && length < schema.minLength) addError(errors, path, 'minLength', `must contain at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && length > schema.maxLength) addError(errors, path, 'maxLength', `must contain at most ${schema.maxLength} characters`);
    const patternRegex = patternRegistry.get(schema);
    if (patternRegex && !patternRegex.test(str)) addError(errors, path, 'pattern', `must match pattern ${schema.pattern}`);
  } else if (schema.type === 'integer' || schema.type === 'number') {
    const number = /** @type {number} */ (value);
    if (schema.minimum !== undefined && number < schema.minimum) addError(errors, path, 'minimum', `must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && number > schema.maximum) addError(errors, path, 'maximum', `must be at most ${schema.maximum}`);
  }
}

/**
 * Compile and validate the complete schema immediately. The returned function
 * performs no coercion and never mutates the instance.
 * @param {unknown} schema
 */
export function compileSchema(schema) {
  assertSchema(schema, '$schema');
  const compiled = /** @type {Record<string,any>} */ (schema);
  return /** @param {unknown} value */ (value) => {
    /** @type {SchemaValidationError[]} */
    const errors = [];
    validateNode(value, compiled, '$', errors);
    return { valid: errors.length === 0, errors };
  };
}
