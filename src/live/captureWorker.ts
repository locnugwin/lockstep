import { findFormEvents } from '@/coach/buckles';
import { buildCapture, packRecording, unpackFrames, type FromCaptureWorker, type ToCaptureWorker } from './buildCapture';

/**
 * Builds the recording of a /live capture off the page's main thread. The build is one
 * 0.4-0.9 s block of work (clean-up, fusing two views, 3-D refinement); on the page it froze
 * the cameras folding away and the coach mid-sentence. useLiveCams starts this worker when a
 * capture starts, so it is loaded long before it is needed.
 */
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ToCaptureWorker>) => void) | null;
  postMessage(message: FromCaptureWorker, transfer?: Transferable[]): void;
};

scope.onmessage = ({ data: msg }) => {
  if (msg.type === 'warm') return scope.postMessage({ type: 'ready' });
  if (msg.type === 'buckles') {
    // the capture so far, built as at the end, and checked for knee buckles and swing-outs (the live coach's
    // worried word mid-walk); a failure only means no word this time
    try {
      const t0 = performance.now();
      const { recording } = buildCapture([unpackFrames(msg.frames[0]), unpackFrames(msg.frames[1])], msg.aspect, msg.duration, msg.limb);
      const { buckles, swingOuts } = recording ? findFormEvents(recording) : { buckles: [], swingOuts: [] };
      scope.postMessage({ type: 'buckles', id: msg.id, buckles, swingOuts, ms: performance.now() - t0 });
    } catch {
      scope.postMessage({ type: 'buckles', id: msg.id, buckles: [], swingOuts: [], ms: 0 });
    }
    return;
  }
  try {
    const t0 = performance.now();
    const { recording, source, problem } = buildCapture([unpackFrames(msg.frames[0]), unpackFrames(msg.frames[1])], msg.aspect, msg.duration, msg.limb);
    const sent = recording ? packRecording(recording) : null;
    scope.postMessage({ type: 'built', id: msg.id, source, problem, recording: sent?.packed ?? null, ms: performance.now() - t0 }, sent?.transfer);
  } catch (e) {
    scope.postMessage({ type: 'failed', id: msg.id, error: e instanceof Error ? e.message : String(e) });
  }
};
