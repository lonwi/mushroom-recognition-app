import { loadTensorflowModel, type Tensor, type TensorflowModel } from 'react-native-fast-tflite';

import { loadCpuModel, runCpuModel } from '@/infra/inference/tflite-runtime';

let nextModelId = 1;

function makeModel(options: {
  inputs: Tensor[];
  outputs: Tensor[];
  run: (buffers: ArrayBuffer[]) => Promise<ArrayBuffer[]>;
  dispose?: () => void;
}): TensorflowModel {
  return {
    name: 'TfliteModel',
    delegates: [],
    inputs: options.inputs,
    outputs: options.outputs,
    runSync: () => [],
    run: options.run,
    equals: () => false,
    dispose: options.dispose ?? (() => {}),
  };
}

async function loadFreshRuntime(mockModel: TensorflowModel) {
  const loadMock = loadTensorflowModel as jest.Mock;
  loadMock.mockReset();
  loadMock.mockResolvedValue(mockModel);
  const uri = `file:///data/user/0/app/cache/model-${nextModelId}.tflite`;
  nextModelId += 1;
  await loadCpuModel(uri);
  return { loadMock };
}

test('pakuje wejście float16 do 2 bajtów na element i dekoduje wyjście float16', async () => {
  let receivedBytes = 0;
  let receivedWords: number[] = [];
  const outHalf = new Uint16Array([0x3c00, 0xc000]); // 1.0, -2.0
  const model = makeModel({
    inputs: [{ name: 'serving_default_args_0', dataType: 'float16', shape: [1, 1, 2, 3] }],
    outputs: [{ name: 'logits', dataType: 'float16', shape: [1, 2] }],
    run: jest.fn(async (buffers: ArrayBuffer[]) => {
      const first = buffers[0];
      if (!first) throw new Error('brak bufora');
      receivedBytes = first.byteLength;
      receivedWords = Array.from(new Uint16Array(first));
      return [outHalf.buffer];
    }),
  });

  await loadFreshRuntime(model);
  const input = Float32Array.from([1, -1, 0, 0.5, -0.5, 65504]);
  const result = await runCpuModel(input);

  expect(receivedBytes).toBe(12);
  expect(receivedWords).toEqual([0x3c00, 0xbc00, 0x0000, 0x3800, 0xb800, 0x7bff]);
  expect(Array.from(result)).toEqual([1, -2]);
});

test('pakuje wartości brzegowe float16 (subnormalne, -0, przepełnienie)', async () => {
  let receivedWords: number[] = [];
  const outHalf = new Uint16Array([0x0001, 0x0400, 0x8000, 0x7c00]);
  const model = makeModel({
    inputs: [{ name: 'x', dataType: 'float16', shape: [1, 1, 2, 3] }],
    outputs: [{ name: 'y', dataType: 'float16', shape: [1, 4] }],
    run: jest.fn(async (buffers: ArrayBuffer[]) => {
      receivedWords = Array.from(new Uint16Array(buffers[0] ?? new ArrayBuffer(0)));
      return [outHalf.buffer];
    }),
  });

  await loadFreshRuntime(model);
  const smallestSubnormal = 2 ** -24;
  const roundUpToSubnormal = 2 ** -25 * 1.5;
  const input = Float32Array.from([
    -0,
    smallestSubnormal,
    roundUpToSubnormal,
    2 ** -14,
    65520,
    -65520,
  ]);
  const result = await runCpuModel(input);

  expect(receivedWords).toEqual([0x8000, 0x0001, 0x0001, 0x0400, 0x7c00, 0xfc00]);
  expect(result[0]).toBeCloseTo(smallestSubnormal, 10);
  expect(result[1]).toBeCloseTo(2 ** -14, 10);
  expect(Object.is(result[2], -0)).toBe(true);
  expect(result[3]).toBe(Number.POSITIVE_INFINITY);
});

test('kopiuje wejście float32 i zwraca logity float32', async () => {
  let receivedBytes = 0;
  const outFloat = Float32Array.from([0.25, -0.75]);
  const model = makeModel({
    inputs: [{ name: 'serving_default_args_0', dataType: 'float32', shape: [1, 1, 1, 3] }],
    outputs: [{ name: 'logits', dataType: 'float32', shape: [1, 2] }],
    run: jest.fn(async (buffers: ArrayBuffer[]) => {
      const first = buffers[0];
      if (!first) throw new Error('brak bufora');
      receivedBytes = first.byteLength;
      return [outFloat.buffer];
    }),
  });

  await loadFreshRuntime(model);
  const result = await runCpuModel(Float32Array.from([-1, 0, 1]));

  expect(receivedBytes).toBe(12);
  expect(Array.from(result)).toEqual([0.25, -0.75]);
});

test('odrzuca układ inny niż NHWC i dynamiczny kształt przed run()', async () => {
  const nchwRun = jest.fn();
  const nchw = makeModel({
    inputs: [{ name: 'x', dataType: 'float32', shape: [1, 3, 2, 2] }],
    outputs: [{ name: 'y', dataType: 'float32', shape: [1, 2] }],
    run: nchwRun,
  });
  await loadFreshRuntime(nchw);
  await expect(runCpuModel(new Float32Array(12))).rejects.toThrow(/NHWC/);
  expect(nchwRun).not.toHaveBeenCalled();

  const dynamic = makeModel({
    inputs: [{ name: 'x', dataType: 'float32', shape: [-1, 2, 2, 3] }],
    outputs: [{ name: 'y', dataType: 'float32', shape: [1, 2] }],
    run: jest.fn(),
  });
  await loadFreshRuntime(dynamic);
  await expect(runCpuModel(new Float32Array(12))).rejects.toThrow(/nieustalony kształt/i);
});

test('dopisuje sygnaturę tensorów do błędu z LiteRT', async () => {
  const model = makeModel({
    inputs: [{ name: 'args_0', dataType: 'float32', shape: [1, 1, 1, 3] }],
    outputs: [{ name: 'logits', dataType: 'float32', shape: [1, 66] }],
    run: jest.fn(async () => {
      throw new Error('TFLite: Failed to run TFLite Model! Status: error');
    }),
  });

  await loadFreshRuntime(model);
  await expect(runCpuModel(new Float32Array(3))).rejects.toThrow(
    /Status: error \[in=\[args_0:float32@1x1x1x3\], out=\[logits:float32@1x66\], delegates=cpu; inputBytes=12\]/,
  );
});

test('współdzieli obietnicę dla tego samego URI i zwalnia nieaktualny model przy wyścigu', async () => {
  const loadMock = loadTensorflowModel as jest.Mock;
  loadMock.mockReset();

  let resolveA!: (model: TensorflowModel) => void;
  let resolveB!: (model: TensorflowModel) => void;
  const disposeA = jest.fn();
  const disposeB = jest.fn();

  const modelA = makeModel({
    inputs: [{ name: 'a', dataType: 'float32', shape: [1, 1, 1, 3] }],
    outputs: [{ name: 'outA', dataType: 'float32', shape: [1, 2] }],
    run: jest.fn(async () => [Float32Array.from([1, 2]).buffer]),
    dispose: disposeA,
  });
  const modelB = makeModel({
    inputs: [{ name: 'b', dataType: 'float32', shape: [1, 1, 1, 3] }],
    outputs: [{ name: 'outB', dataType: 'float32', shape: [1, 2] }],
    run: jest.fn(async () => [Float32Array.from([3, 4]).buffer]),
    dispose: disposeB,
  });

  loadMock
    .mockImplementationOnce(
      () =>
        new Promise<TensorflowModel>((resolve) => {
          resolveA = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<TensorflowModel>((resolve) => {
          resolveB = resolve;
        }),
    );

  const uriA = `file:///data/user/0/app/cache/model-${nextModelId++}.tflite`;
  const uriB = `file:///data/user/0/app/cache/model-${nextModelId++}.tflite`;

  const pA1 = loadCpuModel(uriA);
  const pA2 = loadCpuModel(uriA);
  expect(loadMock).toHaveBeenCalledTimes(1);

  const pB = loadCpuModel(uriB);
  expect(loadMock).toHaveBeenCalledTimes(2);

  resolveB(modelB);
  await pB;
  expect(disposeB).not.toHaveBeenCalled();

  resolveA(modelA);
  await expect(pA1).rejects.toThrow(/zastąpione nowszym żądaniem/);
  await expect(pA2).rejects.toThrow(/zastąpione nowszym żądaniem/);
  expect(disposeA).toHaveBeenCalledTimes(1);

  const result = await runCpuModel(new Float32Array(3));
  expect(Array.from(result)).toEqual([3, 4]);
});

test('runCpuModel używa tej samej instancji modelu mimo przeładowania w trakcie run()', async () => {
  let releaseRun!: () => void;
  const disposeOld = jest.fn();
  const oldModel = makeModel({
    inputs: [{ name: 'old', dataType: 'float32', shape: [1, 1, 1, 3] }],
    outputs: [{ name: 'outOld', dataType: 'float16', shape: [1, 2] }],
    run: jest.fn(
      () =>
        new Promise<ArrayBuffer[]>((resolve) => {
          releaseRun = () => resolve([new Uint16Array([0x3c00, 0x4000]).buffer]);
        }),
    ),
    dispose: disposeOld,
  });
  const newModel = makeModel({
    inputs: [{ name: 'new', dataType: 'float32', shape: [1, 1, 1, 3] }],
    outputs: [{ name: 'outNew', dataType: 'float32', shape: [1, 4] }],
    run: jest.fn(async () => [Float32Array.from([9, 8, 7, 6]).buffer]),
  });

  await loadFreshRuntime(oldModel);
  const runPromise = runCpuModel(new Float32Array(3));

  await loadFreshRuntime(newModel);
  expect(disposeOld).toHaveBeenCalledTimes(1);

  releaseRun();
  const logits = await runPromise;
  expect(Array.from(logits)).toEqual([1, 2]);
});
