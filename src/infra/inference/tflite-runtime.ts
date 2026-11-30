import { loadTensorflowModel, type Tensor, type TensorflowModel } from 'react-native-fast-tflite';

import { selectBundledFileUri } from '@/infra/inference/bundled-asset-uri';

/**
 * LiteRT na CPU. Pusta lista delegatów nie włącza NNAPI ani GPU.
 * Biblioteki GPU nie są w pluginie, bo weszłyby też do buildu produkcyjnego.
 * Ścieżka musi być `file://`. Nazwa zasobu Androida (`assets_…`) psuje `URL`.
 */
let loaded: TensorflowModel | null = null;
let loadedUri: string | null = null;
let latestLoadId = 0;
let loading: { id: number; uri: string; promise: Promise<TensorflowModel> } | null = null;

const FLOAT32_SCRATCH = new Float32Array(1);
const UINT32_SCRATCH = new Uint32Array(FLOAT32_SCRATCH.buffer);

function float32ToFloat16Bits(value: number): number {
  FLOAT32_SCRATCH[0] = value;
  const bits = UINT32_SCRATCH[0] ?? 0;
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  const mantissa = bits & 0x7fffff;

  if (exponent === 0xff) {
    if (mantissa === 0) return sign | 0x7c00;
    return sign | 0x7e00 | (mantissa >>> 13);
  }

  const unbiased = exponent - 127;
  if (unbiased > 15) return sign | 0x7c00;
  if (unbiased < -25) return sign;

  if (unbiased < -14) {
    const shift = -14 - unbiased;
    const significand = mantissa | 0x800000;
    const halfMantissa = significand >>> (13 + shift);
    const remainder = significand & ((1 << (13 + shift)) - 1);
    const halfway = 1 << (12 + shift);
    const roundUp = remainder > halfway || (remainder === halfway && (halfMantissa & 1) === 1);
    return sign | (halfMantissa + (roundUp ? 1 : 0));
  }

  const halfExponent = unbiased + 15;
  const halfMantissa = mantissa >>> 13;
  const remainder = mantissa & 0x1fff;
  const roundUp = remainder > 0x1000 || (remainder === 0x1000 && (halfMantissa & 1) === 1);
  return sign | (((halfExponent << 10) | halfMantissa) + (roundUp ? 1 : 0));
}

function float16BitsToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exponent = (bits >>> 10) & 0x1f;
  const mantissa = bits & 0x3ff;
  if (exponent === 0) return sign * (mantissa / 1024) * 2 ** -14;
  if (exponent === 0x1f) return mantissa === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

function formatTensors(tensors: readonly Tensor[]): string {
  if (tensors.length === 0) return 'brak';
  return tensors
    .map((tensor) => `${tensor.name}:${tensor.dataType}@${tensor.shape.join('x')}`)
    .join(',');
}

function modelSignature(model: TensorflowModel): string {
  const delegates = model.delegates.length > 0 ? model.delegates.join(',') : 'cpu';
  return `in=[${formatTensors(model.inputs)}], out=[${formatTensors(model.outputs)}], delegates=${delegates}`;
}

function copyFloat32Buffer(input: Float32Array): ArrayBuffer {
  const copy = new ArrayBuffer(input.byteLength);
  new Uint8Array(copy).set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  return copy;
}

function encodeFloat16Buffer(input: Float32Array): ArrayBuffer {
  const copy = new ArrayBuffer(input.length * 2);
  const view = new Uint16Array(copy);
  for (let index = 0; index < input.length; index += 1) {
    view[index] = float32ToFloat16Bits(input[index] ?? 0);
  }
  return copy;
}

function elementCount(shape: readonly number[]): number | null {
  if (shape.length === 0) return null;
  let total = 1;
  for (const dim of shape) {
    if (!Number.isInteger(dim) || dim <= 0) return null;
    total *= dim;
  }
  return total;
}

function prepareInputBuffer(input: Float32Array, model: TensorflowModel): ArrayBuffer {
  if (model.inputs.length === 0) return copyFloat32Buffer(input);
  if (model.inputs.length !== 1) {
    throw new Error(
      `Model ma ${model.inputs.length} wejść, oczekiwano 1 (${modelSignature(model)}).`,
    );
  }
  const tensor = model.inputs[0];
  if (!tensor) throw new Error(`Brak opisu wejścia modelu (${modelSignature(model)}).`);
  const expected = elementCount(tensor.shape);
  if (expected === null) {
    throw new Error(`Model ma nieustalony kształt wejścia (${modelSignature(model)}).`);
  }
  if (expected !== input.length) {
    throw new Error(
      `Rozmiar tensora wejściowego nie zgadza się z modelem: otrzymano ${input.length}, oczekiwano ${expected} (${modelSignature(model)}).`,
    );
  }
  if (tensor.shape.length === 4 && tensor.shape[3] !== 3) {
    throw new Error(`Model wymaga układu innego niż NHWC (${modelSignature(model)}).`);
  }
  if (tensor.dataType === 'float32') return copyFloat32Buffer(input);
  if (tensor.dataType === 'float16') return encodeFloat16Buffer(input);
  throw new Error(
    `Nieobsługiwany typ wejścia modelu: ${tensor.dataType} (${modelSignature(model)}).`,
  );
}

function extractOutputLogits(first: ArrayBuffer, model: TensorflowModel): Float32Array {
  if (model.outputs.length === 0) return new Float32Array(first);
  if (model.outputs.length !== 1) {
    throw new Error(
      `Model ma ${model.outputs.length} wyjść, oczekiwano 1 (${modelSignature(model)}).`,
    );
  }
  const tensor = model.outputs[0];
  if (!tensor) throw new Error(`Brak opisu wyjścia modelu (${modelSignature(model)}).`);
  let logits: Float32Array;
  if (tensor.dataType === 'float32') {
    logits = new Float32Array(first);
  } else if (tensor.dataType === 'float16') {
    const words = new Uint16Array(first);
    logits = new Float32Array(words.length);
    for (let index = 0; index < words.length; index += 1) {
      logits[index] = float16BitsToFloat32(words[index] ?? 0);
    }
  } else {
    throw new Error(
      `Nieobsługiwany typ wyjścia modelu: ${tensor.dataType} (${modelSignature(model)}).`,
    );
  }
  const expected = elementCount(tensor.shape);
  if (expected !== null && logits.length !== expected) {
    throw new Error(
      `Rozmiar wyjścia modelu nie zgadza się z kształtem: otrzymano ${logits.length}, oczekiwano ${expected} (${modelSignature(model)}).`,
    );
  }
  return logits;
}

export async function loadCpuModel(fileUri: string): Promise<void> {
  const uri = selectBundledFileUri(fileUri);
  if (!uri) {
    throw new Error(`Model wymaga ścieżki file://, dostał: ${fileUri}`);
  }
  if (loaded && loadedUri === uri) {
    if (loading && loading.uri !== uri) {
      latestLoadId += 1;
      loading = null;
    }
    return;
  }
  if (!loading || loading.uri !== uri) {
    const requestId = ++latestLoadId;
    const pending = loadTensorflowModel({ url: uri }, [])
      .then((model) => {
        if (requestId !== latestLoadId) {
          model.dispose();
          throw new Error(`Ładowanie modelu zostało zastąpione nowszym żądaniem (${uri}).`);
        }
        if (loaded && loaded !== model) {
          loaded.dispose();
        }
        loaded = model;
        loadedUri = uri;
        if (loading?.id === requestId) loading = null;
        return model;
      })
      .catch((error: unknown) => {
        if (loading?.id === requestId) loading = null;
        throw error;
      });
    loading = { id: requestId, uri, promise: pending };
  }
  await loading.promise;
}

export async function runCpuModel(input: Float32Array): Promise<Float32Array> {
  const model = loaded;
  if (!model) throw new Error('Model nie jest załadowany.');
  const buffer = prepareInputBuffer(input, model);
  let outputs: ArrayBuffer[];
  try {
    outputs = await model.run([buffer]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${detail} [${modelSignature(model)}; inputBytes=${buffer.byteLength}]`);
  }
  const first = outputs[0];
  if (!first) throw new Error(`Model nie zwrócił logitów (${modelSignature(model)}).`);
  return extractOutputLogits(first, model);
}
