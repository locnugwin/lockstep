import { BrowserRouter, Route, Routes } from 'react-router';
import LiveDemoPage from '@/pages/LiveDemoPage';
import LandingPage from '@/pages/LandingPage';
import VideoAssessPage from '@/pages/VideoAssessPage';
import VideoReviewPage from '@/pages/VideoReviewPage';
import TrackingLabPage from '@/pages/TrackingLabPage';
import DebriefPage from '@/pages/DebriefPage';
import MelissaPlayground from '@/live/dev/MelissaPlayground';
import SimPlayground from '@/live/dev/SimPlayground';
import PlanPlayground from '@/live/dev/PlanPlayground';

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/live" element={<LiveDemoPage />} />
        <Route path="/live/debrief/:sessionId" element={<DebriefPage />} />
        <Route path="/assess" element={<VideoAssessPage />} />
        <Route path="/assess/review" element={<VideoReviewPage />} />
        <Route path="/lab" element={<TrackingLabPage />} />
        {/* pieces of /live on their own, for development */}
        <Route path="/dev/melissa" element={<MelissaPlayground />} />
        <Route path="/dev/sim" element={<SimPlayground />} />
        <Route path="/dev/plan" element={<PlanPlayground />} />
      </Routes>
    </BrowserRouter>
  );
}
