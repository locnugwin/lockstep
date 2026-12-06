const LETTERS = [
    { transform: 'translate(392.0,820) scale(0.82,-0.82)', d: 'M28 279Q28 365 66.0 430.5Q104 496 170.0 531.0Q236 566 318 566Q400 566 466.0 531.0Q532 496 570.0 430.5Q608 365 608 279Q608 193 569.5 127.5Q531 62 464.5 27.0Q398 -8 316 -8Q234 -8 168.5 27.0Q103 62 65.5 127.0Q28 192 28 279ZM434 279Q434 346 400.5 382.0Q367 418 318 418Q268 418 235.0 382.5Q202 347 202 279Q202 212 234.5 176.0Q267 140 316 140Q365 140 399.5 176.0Q434 212 434 279Z' },
    { transform: 'translate(910.3,820) scale(0.82,-0.82)', d: 'M308 566Q413 566 483.5 511.0Q554 456 576 356H394Q371 420 305 420Q258 420 230.0 383.5Q202 347 202 279Q202 211 230.0 174.5Q258 138 305 138Q371 138 394 202H576Q554 104 483.0 48.0Q412 -8 308 -8Q226 -8 162.5 27.0Q99 62 63.5 127.0Q28 192 28 279Q28 366 63.5 431.0Q99 496 162.5 531.0Q226 566 308 566Z' },
    { transform: 'translate(1402.4,820) scale(0.82,-0.82)', d: 'M403 0 233 234V0H62V740H233V331L402 558H613L381 278L615 0Z' },
    { transform: 'translate(1905.2,820) scale(0.82,-0.82)', d: 'M32 183H201Q204 154 228.0 136.0Q252 118 287 118Q319 118 336.5 130.5Q354 143 354 163Q354 187 329.0 198.5Q304 210 248 224Q188 238 148.0 253.5Q108 269 79.0 302.5Q50 336 50 393Q50 441 76.5 480.5Q103 520 154.5 543.0Q206 566 277 566Q382 566 442.5 514.0Q503 462 512 376H354Q350 405 328.5 422.0Q307 439 272 439Q242 439 226.0 427.5Q210 416 210 396Q210 372 235.5 360.0Q261 348 315 336Q377 320 416.0 304.5Q455 289 484.5 254.5Q514 220 515 162Q515 113 487.5 74.5Q460 36 408.5 14.0Q357 -8 289 -8Q216 -8 159.0 17.0Q102 42 69.0 85.5Q36 129 32 183Z' },
    { transform: 'translate(2358.8,820) scale(0.82,-0.82)', d: 'M373 145V0H286Q193 0 141.0 45.5Q89 91 89 194V416H21V558H89V694H260V558H372V416H260V192Q260 167 272.0 156.0Q284 145 312 145Z' },
    { transform: 'translate(2687.7,820) scale(0.82,-0.82)', d: 'M585 238H198Q202 186 231.5 158.5Q261 131 304 131Q368 131 393 185H575Q561 130 524.5 86.0Q488 42 433.0 17.0Q378 -8 310 -8Q228 -8 164.0 27.0Q100 62 64.0 127.0Q28 192 28 279Q28 366 63.5 431.0Q99 496 163.0 531.0Q227 566 310 566Q391 566 454.0 532.0Q517 498 552.5 435.0Q588 372 588 288Q588 264 585 238ZM413 333Q413 377 383.0 403.0Q353 429 308 429Q265 429 235.5 404.0Q206 379 199 333Z' },
    { transform: 'translate(3188.8,820) scale(0.82,-0.82)', d: 'M405 566Q474 566 530.0 531.0Q586 496 618.5 431.0Q651 366 651 280Q651 194 618.5 128.5Q586 63 530.0 27.5Q474 -8 405 -8Q347 -8 302.5 16.0Q258 40 233 78V-266H62V558H233V479Q258 518 302.0 542.0Q346 566 405 566ZM354 417Q303 417 267.5 380.0Q232 343 232 279Q232 215 267.5 178.0Q303 141 354 141Q405 141 441.0 178.5Q477 216 477 280Q477 344 441.5 380.5Q406 417 354 417Z' },
  ];
  
  export default function LockstepLogo({ className = '' }: { className?: string }) {
    return (
      <svg viewBox="70 55 3721 1000" role="img" aria-label="Lockstep" className={className}>
        {/* The "L": swings in from the hip and plants its foot */}
        <g data-boop="leg" className="origin-[173px_100px] animate-step-in [transform-box:view-box] motion-reduce:animate-none">
          {/* socket */}
          <path className="fill-tide" d="M96 92 C128 112 200 108 250 70 C262 150 252 250 224 345 Q218 372 196 380 L150 380 Q128 372 122 345 C100 262 88 172 96 92 Z"/>
          <path fill="none" stroke="white" strokeOpacity=".55" strokeWidth="9" strokeLinecap="round" d="M120 140 C119 200 128 262 143 320"/>
          {/* adapter */}
          <rect className="fill-ink" x="138" y="388" width="70" height="38" rx="9"/>
          <path className="fill-[#81a1c1]" d="M150 426 H196 L192 450 H154 Z"/>
          {/* pylon */}
          <rect className="fill-[#81a1c1]" x="149" y="448" width="48" height="238" rx="5"/>
          <rect fill="white" fillOpacity=".5" x="158" y="454" width="9" height="226" rx="3.5"/>
          <rect className="fill-ink" x="138" y="470" width="70" height="22" rx="6"/>
          <rect className="fill-ink" x="138" y="662" width="70" height="26" rx="6"/>
          {/* ankle */}
          <circle className="fill-ink" cx="173" cy="713" r="31"/>
          <circle className="fill-[#81a1c1]" cx="173" cy="713" r="11"/>
          {/* foot: forms the base of the L */}
          <path className="fill-ink" d="M126 750 Q134 730 154 732 L198 732 C228 738 262 758 305 768 C342 776 372 784 374 802 Q376 820 352 820 L146 820 Q122 820 120 798 Q119 774 126 750 Z"/>
          <path fill="none" className="stroke-frost" strokeWidth="9" strokeLinecap="round" d="M143 800 H350"/>
        </g>
  
        {/* "ockstep": each letter rises after the foot lands */}
        {LETTERS.map((letter, i) => (
          <g
            key={i}
            data-boop="letter"
            className="origin-bottom animate-rise-in [transform-box:fill-box] motion-reduce:animate-none"
            style={{ animationDelay: `${750 + i * 90}ms` }}
          >
            <path className="fill-ink" transform={letter.transform} d={letter.d} />
          </g>
        ))}
      </svg>
    );
  }