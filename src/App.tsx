import { BrowserRouter, Route, Routes } from 'react-router';
import LiveDemoPage from '@/pages/LiveDemoPage';
import LandingPage from '@/pages/LandingPage';

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/live" element={<LiveDemoPage />} />
      </Routes>
    </BrowserRouter>
  );
}
