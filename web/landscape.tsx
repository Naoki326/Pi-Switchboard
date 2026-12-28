export function Landscape() {
  return (
    <svg viewBox="0 0 500 160" preserveAspectRatio="xMaxYMid slice" className="landscape" aria-hidden="true">
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor="light-dark(#c2ddff, #192553)" />
          <stop offset=".68" stopColor="light-dark(#fff1d4, #655991)" />
        </linearGradient>
        <linearGradient id="lake" x2="0" y2="1">
          <stop stopColor="light-dark(#ffeed9, #db99ae)" />
          <stop offset=".45" stopColor="light-dark(#a9d9ef, #6566af)" />
          <stop offset="1" stopColor="light-dark(#70badb, #444883)" />
        </linearGradient>
        <path id="fir" d="M0 0l-5 17 3-1-6 13 4-1-7 14 10-2v6h2v-6l10 2-7-14 4 1-6-13 3 1Z" />
        <path id="spark" d="M0-4Q0 0 3 0Q0 0 0 4Q0 0-3 0Q0 0 0-4" />
      </defs>
      <path fill="url(#sky)" d="M0 0h500v160H0z" />
      <g fill="light-dark(#fffceb, #fff0c7)">
        <circle cx="321" cy="48" r="42" opacity=".13" />
        <circle cx="321" cy="48" r="31" opacity=".26" />
        <circle cx="321" cy="48" r="22" />
        <circle cx="312" cy="46" r="4" fill="light-dark(transparent, #e4bd8d)" opacity=".6" />
        <circle cx="322" cy="59" r="2.6" fill="light-dark(transparent, #e4bd8d)" />
      </g>
      <g fill="light-dark(transparent, #fff3d6)">
        {[
          [130, 38],
          [174, 12],
          [232, 33],
          [268, 15],
          [365, 36],
          [400, 19],
          [462, 32],
          [480, 11],
        ].map(([x, y]) => (
          <use key={x} href="#spark" x={x} y={y} />
        ))}
        <path d="M345 26l48-23-45 23Z" />
      </g>
      <path
        fill="light-dark(#fff, #7976bb)"
        opacity=".65"
        d="M186 48q6-6 13-5 3-8 15-6 7-11 20-8 9 1 13 9 15-1 19 5l24 5Zm164-18q12-4 24-3 7-8 18-7 14-12 28 2 9-1 17 5l16 3Z"
      />
      <path
        fill="none"
        stroke="light-dark(#5b708f, transparent)"
        strokeWidth="1.6"
        strokeLinecap="round"
        d="M262 37q4 0 6 4 1-5 5-6m-41-14q6 0 9 5 2-6 7-7m31 8q4 0 6 4 1-5 5-6"
      />
      <path
        fill="light-dark(#a8bbdf, #57548e)"
        d="M0 85l74-22 39 10 64-23 32 17 28-6 26 13 26-4 27 11 37-17 20-2 42-22 33 15 52-9v68H0Z"
      />
      <path fill="light-dark(#fff5e6, #b9a9cf)" d="M368 65l47-25 33 15-22-5-6 4-7-7-12 10 1-5Z" />
      <path
        fill="light-dark(#849ecf, #414781)"
        d="M0 51l40-11 40 13 10-3 46 12 43 15 21-6 44 10 21-3 27 10 55 3 39-20 12 2 55-23 47 9v56H0Z"
      />
      <path fill="url(#lake)" d="M0 91h500v69H0z" />
      <path
        fill="light-dark(#fff9da, #ffcbac)"
        d="M304 93h36l-10 2h-15Zm-4 5h36l-5 1h-27Zm17 4h28l-3 1h-26Zm-18 6h29v1h-33Zm16 6h35l-31 1Zm-32 7h41l-30 2Z"
      />
      <path
        fill="light-dark(#5d90b2, #34386a)"
        d="M0 59q86 9 153 21l28-3 56 11 19 1 24 8-97 3L0 124ZM500 66l-40-4-82 21-38 13 160 6Z"
      />
      <path fill="light-dark(#478684, #232e53)" d="M0 71q103 4 228 29l35 8-47 4-216 27Zm500-1L363 96l-10 4 147 5Z" />
      <g fill="light-dark(#367b76, #222b51)">
        {[174, 148, 186, 199, 230, 372, 384, 399, 416, 440, 455].map((x, i) => (
          <use
            key={x}
            href="#fir"
            transform={`translate(${x} ${96 - (i % 3) * 5}) scale(${0.27 + (i % 3) * 0.14}) translate(0 -40)`}
          />
        ))}
      </g>
      <path fill="light-dark(#87bd94, #364364)" d="M0 83Q85 67 166 104l136 42 57 14H0Z" />
      <path fill="light-dark(#6ea786, #314063)" d="M500 89q-45 0-111 26l-95 28-110 17h316Z" />
      <path fill="light-dark(#ffe6b4, #967b88)" d="M428 112q-72 15-36 18 62 6-32 30h-49q108-24 71-27-41-4 46-21Z" />
      <g strokeLinejoin="round">
        <path fill="light-dark(#ad694b, #67424c)" d="M390 97h34v18h-34zM395 77h6v13h-6z" />
        <path fill="light-dark(#ffda9a, #ab655a)" d="M418 97l12-15 13 15v18h-25Z" />
        <path fill="light-dark(#c54f3e, #843d4e)" d="M384 99l14-18h32l-14 18Z" />
        <path fill="none" stroke="light-dark(#713f53,#442e46)" strokeWidth="3" d="M414 100l16-19 16 19" />
        <path fill="#ffeb9c" d="M396 102h5v7h-5Zm7 0h5v7h-5Zm25-7h5v5h-5Z" />
        <path fill="#694355" d="M426 104h8v11h-8z" />
        <path fill="none" stroke="#fff" opacity=".58" strokeLinecap="round" strokeWidth="3" d="M398 72c1-7-12-4-14-11" />
      </g>
      <path fill="light-dark(#427f74, #202848)" d="M0 93q138-1 219 35l95 32H0Zm500 8q-59 6-91 37l-38 22h129Z" />
      <g fill="light-dark(#245b5e, #161f3d)">
        {[
          [99, 60, 1.6],
          [134, 77, 1.1],
          [162, 94, 0.86],
          [181, 109, 0.52],
          [452, 72, 1.22],
          [465, 89, 1.1],
          [484, 47, 1.96],
          [500, 64, 1.6],
        ].map(([x, y, k]) => (
          <use key={x} href="#fir" transform={`translate(${x} ${y}) scale(${k})`} />
        ))}
        <path d="M0 120Q118 93 246 160H0Zm410 40q44-43 90-36v36Z" />
      </g>
      <path
        stroke="#f9c570"
        strokeWidth="3"
        strokeLinecap="round"
        d="M208 128h1m21 12h1m9-3h1m179 9h1m6-6h1m10 4h1m14-16h1"
      />
    </svg>
  )
}
