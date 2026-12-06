import { useRef } from 'react';
import { BackButton } from '@/components/BackButton';
import { CoachAvatar, type CoachAvatarHandle } from '@/components/CoachAvatar';
import { DevSettings } from '@/components/DevSettings';
import { Panel } from '@/components/Panel';
import { WebcamFeed } from '@/components/Webcam';

export default function LiveDemoPage() {
  const coach = useRef<CoachAvatarHandle>(null);

  return (
    <div className="flex h-full flex-col">
      <header className="px-4 pt-4 md:px-6 md:pt-6">
        <BackButton />
      </header>

      <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 md:grid-cols-2 md:gap-6 md:p-6">
        <div className="grid min-h-0 grid-rows-2 gap-4 md:gap-6">
          <Panel label="Coach" className="relative overflow-hidden">
            <CoachAvatar ref={coach} />
          </Panel>
          <Panel label="Transcript" />
        </div>

        <Panel label="Live feed" className="relative min-h-[50vh] overflow-hidden md:min-h-0">
          <WebcamFeed onLive={() => void coach.current?.speak("Camera's on. Walk at your own pace, and stop any time you need to.")} />
        </Panel>
      </main>

      {/* voice tuning: press "s" */}
      <DevSettings onSpeak={(text) => void coach.current?.speak(text)} />
    </div>
  );
}