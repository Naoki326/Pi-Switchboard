const portraits = [
  ['#ddd8ff', '#9984ec', '#6556b4'],
  ['#ffe7ab', '#ffba55', '#99522d'],
  ['#ffdae7', '#fff7ee', '#fb8baa'],
  ['#c9eeff', '#63b7ed', '#346895'],
  ['#c8f5dc', '#75d3a2', '#309672'],
  ['#ffddd0', '#ff936d', '#c95449'],
]

export function Avatar({ id, size = 40 }: { id: number; size?: number }) {
  const n = id % portraits.length
  const [bg, fur, detail] = portraits[n]
  const cat = n === 0 || n === 5
  const rabbit = n === 2
  const frog = n === 4
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" style={{ flex: 'none', borderRadius: '38%' }}>
      <rect width="48" height="48" fill={bg} />
      <g fill={fur}>
        {[false, true].map((flip) => (
          <g key={Number(flip)} transform={flip ? 'translate(48 0) scale(-1 1)' : undefined}>
            {cat ? (
              <path d="M7 23 8 9Q9 5 12 8L23 17Z" />
            ) : rabbit ? (
              <>
                <rect x="10" y="3" width="10" height="24" rx="5" transform="rotate(-9 15 15)" />
                <path stroke={detail} strokeWidth="3.5" strokeLinecap="round" d="M14 9l1 8" />
              </>
            ) : n === 3 ? null : (
              <>
                <circle cx={frog ? 14 : 12} cy={frog ? 19 : 15} r={frog ? 9 : 7} />
                {!frog && <circle cx="12" cy="15" r="3.7" fill={detail} />}
              </>
            )}
          </g>
        ))}
        <path d="M4 49V32Q4 13 24 13T44 32V49Z" />
      </g>
      {n === 3 && <path d="M9 48V32Q9 16 24 23Q39 16 39 32V48Z" fill="#fff" />}
      {cat && <path stroke={detail} strokeWidth="2.5" strokeLinecap="round" d="M20 14l1 4m4-4v4m4-4-1 4" />}
      {[15, 33].map((x) => (
        <g key={x}>
          {frog && <circle cx={x} cy="20" r="5.2" fill="#fff" />}
          <ellipse cx={x} cy={frog ? 20 : 28} rx="2" ry="2.55" fill="#29243e" />
          <ellipse cx={x === 15 ? 12 : 36} cy={frog ? 28 : 33} rx="3.4" ry="1.9" fill="#ff8085" opacity=".75" />
        </g>
      ))}
      {n === 3 ? (
        <path d="m19 32 5-3 5 3-5 4Z" fill="#ffab40" />
      ) : frog ? (
        <path d="M18 29q6 6 12 0" stroke="#272437" strokeWidth="2" fill="none" strokeLinecap="round" />
      ) : (
        <>
          <ellipse cx="24" cy="33" rx="7.8" ry="5.7" fill="#fff8e9" />
          <path d="M21 30Q24 28 27 30L24 33Z" fill="#29243e" />
          <path d="M20 34q2 2 4-1 2 3 4 1" stroke="#29243e" fill="none" strokeWidth="1.6" strokeLinecap="round" />
        </>
      )}
    </svg>
  )
}
