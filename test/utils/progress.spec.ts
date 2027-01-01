import { expect } from 'chai';
import sinon from 'sinon';
import {
  ProgressIndicator,
  ProgressStream,
  configureProgressFromArgs,
  isProgressEnabled,
  setProgressEnabled,
  withProgress,
} from '../../src/utils/progress';

const createMockStream = (isTTY: boolean): { stream: ProgressStream; chunks: string[] } => {
  const chunks: string[] = [];
  const stream: ProgressStream = {
    isTTY,
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    },
  };
  return { stream, chunks };
};

describe('ProgressIndicator', () => {
  let clock: sinon.SinonFakeTimers;
  const origNoProgress = process.env.CHT_NO_PROGRESS;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: 1000 });
    setProgressEnabled(true);
    delete process.env.CHT_NO_PROGRESS;
  });

  afterEach(() => {
    clock.restore();
    setProgressEnabled(true);
    if (origNoProgress === undefined) delete process.env.CHT_NO_PROGRESS;
    else process.env.CHT_NO_PROGRESS = origNoProgress;
  });

  it('renders animated spinner frames in interactive TTY mode and clears on succeed', () => {
    const { stream, chunks } = createMockStream(true);
    const indicator = new ProgressIndicator('Context analysis', {
      step: 2,
      total: 4,
      stream,
      isTTY: true,
      isCI: false,
      intervalMs: 100,
    });

    indicator.start();
    expect(chunks.length).to.equal(1);
    expect(chunks[0]).to.include('[2/4] Context analysis');

    clock.tick(250);
    expect(chunks.length).to.be.greaterThan(2);

    indicator.succeed('Context analysis complete');
    const last = chunks[chunks.length - 1];
    expect(last).to.include('✓ [2/4] Context analysis complete');
    expect(last).to.include('250ms');
    expect(last.endsWith('\n')).to.equal(true);
  });

  it('emits clean ANSI-free single lines in CI / non-TTY mode with no timers', () => {
    const { stream, chunks } = createMockStream(false);
    const indicator = new ProgressIndicator('Documentation search', {
      step: 1,
      total: 4,
      stream,
      isTTY: false,
      isCI: true,
    });

    indicator.start();
    clock.tick(1500);
    indicator.succeed();

    expect(chunks).to.deep.equal([
      '... [1/4] Documentation search\n',
      '✓ [1/4] Documentation search (1.5s)\n',
    ]);
    for (const chunk of chunks) {
      expect(chunk).to.not.include('\x1b[');
      expect(chunk).to.not.include('\r');
    }
  });

  it('produces no output when disabled via --no-progress or CHT_NO_PROGRESS', () => {
    const remaining = configureProgressFromArgs(['node', 'cli.js', '--no-progress', 'tickets/1.md']);
    expect(remaining).to.deep.equal(['node', 'cli.js', 'tickets/1.md']);
    expect(isProgressEnabled()).to.equal(false);

    const { stream, chunks } = createMockStream(true);
    const indicator = new ProgressIndicator('Code generation', { stream, isTTY: true, isCI: false });
    indicator.start();
    clock.tick(500);
    indicator.succeed();
    expect(chunks).to.deep.equal([]);

    setProgressEnabled(true);
    process.env.CHT_NO_PROGRESS = '1';
    expect(isProgressEnabled()).to.equal(false);
  });

  it('wraps async operations cleanly in withProgress on both resolve and reject', async () => {
    const { stream, chunks } = createMockStream(false);
    const val = await withProgress(
      'Validation',
      async () => {
        clock.tick(200);
        return 42;
      },
      { stream, isTTY: false, isCI: true },
    );
    expect(val).to.equal(42);
    expect(chunks[chunks.length - 1]).to.include('✓ Validation (200ms)');

    let caught = false;
    try {
      await withProgress(
        'Test generation',
        async () => {
          clock.tick(300);
          throw new Error('boom');
        },
        { stream, isTTY: false, isCI: true },
      );
    } catch (err) {
      caught = true;
      expect((err as Error).message).to.equal('boom');
    }
    expect(caught).to.equal(true);
    expect(chunks[chunks.length - 1]).to.include('✗ Test generation (300ms)');
  });
});
