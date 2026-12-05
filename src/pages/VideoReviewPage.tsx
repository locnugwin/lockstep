import { useState } from 'react';
import { Link, useLocation } from 'react-router';
import { BackButton } from '@/components/BackButton';
import { Panel } from '@/components/Panel';

export type VideoReviewLocationState = {
  videoUrl: string;
  fileName: string;
};

function isReviewState(value: unknown): value is VideoReviewLocationState {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.videoUrl === 'string' && typeof record.fileName === 'string';
}

export default function VideoReviewPage() {
  const location = useLocation();
  const review = isReviewState(location.state) ? location.state : null;

  return (
    <div className="flex h-full flex-col">
      <header className="px-4 pt-4 md:px-6 md:pt-6">
        <BackButton to="/assess" label="Assessment" />
      </header>
      <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 md:grid-cols-2 md:gap-6 md:p-6">
        <div className="grid min-h-0 grid-rows-2 gap-4 md:gap-6">
          <Panel label="Coach" />
          <Panel label="Transcript" />
        </div>

        <Panel label="Recording" className="relative h-full min-h-[50vh] overflow-hidden md:min-h-0">
          {review ? <Recording videoUrl={review.videoUrl} fileName={review.fileName} /> : <MissingRecording />}
        </Panel>
      </main>
    </div>
  );
}

function Recording({ videoUrl, fileName }: VideoReviewLocationState) {
  const [failed, setFailed] = useState(false);

  return (
    <>
      <p className="absolute top-4 left-4 z-10 max-w-[calc(100%-8.5rem)] truncate rounded-full bg-ink/75 px-3 py-1 text-sm text-white">
        {fileName}
      </p>
      <Link
        to="/assess"
        className="absolute top-4 right-4 z-20 rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
      >
        New video
      </Link>
      {failed ? (
        <div className="absolute inset-0 flex items-center justify-center bg-ink px-6 text-center text-white">
          <p>This browser can’t play that video.</p>
        </div>
      ) : (
        <video
          src={videoUrl}
          controls
          autoPlay
          muted
          playsInline
          onError={() => setFailed(true)}
          className="absolute inset-0 h-full w-full bg-ink object-contain"
        />
      )}
    </>
  );
}

function MissingRecording() {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-lg text-ink-soft">Please upload a video to receive an assessment.</p>
      <Link
        to="/assess"
        className="rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
      >
        Upload video
      </Link>
    </div>
  );
}
