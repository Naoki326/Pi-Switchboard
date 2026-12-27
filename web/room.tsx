import './room.css'

const looks = [
  {
    hair: '#26365b', shine: '#42618a', skin: '#ffcf9d', shirt: '#54dfcf', shade: '#228495',
    accessory: <>
      <path fill="#191933" d="M5 12V7h2V4h4V2h10v2h4v3h2v5h2v8h-5v-8h1V8h-2V6H9v2H7v4h1v8H3v-8Z"/>
      <path fill="#ff805c" d="M6 12V7h2V5h3V3h10v2h3v2h2v5h2v7h-3v-6h-1V8h-2V6H10v2H8v5H7v6H4v-7Z"/>
      <path fill="#ffd185" d="M11 3h9v1h-9ZM4 12h2v5H4Zm22 0h2v5h-2Z"/>
      <path fill="#191933" d="M25 19h2v3h-8v-2h3v1h3Z"/>
    </>,
  },
  {
    hair: '#8d403b', shine: '#cc6342', skin: '#ffddb0', shirt: '#ffb448', shade: '#c85a35',
    accessory: <>
      <path fill="#211930" d="M7 14H4v3H2v7h2v2h3v-2h3v-4H7Zm18 0h3v3h2v7h-2v2h-3v-2h-3v-4h3Z"/>
      <path fill="#a94a39" d="M5 16h2v5h2v2H6v2H5v-2H3v-5h2Zm20 0h2v2h2v5h-2v2h-1v-2h-3v-2h2Z"/>
      <path fill="#ff8563" d="M4 18h2v3H4Zm22 0h2v3h-2Z"/>
      <path fill="#ffd449" d="M22 6h2v2h2v2h-2v2h-2v-2h-2V8h2ZM6 13h3v2H6Zm17 0h3v2h-3Z"/>
      <path fill="#fff3b3" d="M22 8h2v2h-2Z"/>
    </>,
  },
  {
    hair: '#cec5ff', shine: '#fff5fc', skin: '#e9ab84', shirt: '#b99aff', shade: '#7250ba',
    accessory: <>
      <path fill="#e4dbff" d="M14 5V3h2V1h4v2h-2v2ZM8 10h2v9H8Zm14-1h2v10h-2Z"/>
      <path fill="#272745" fillRule="evenodd" d="M8 14h7v5H8Zm1 1v3h5v-3Zm8-1h7v5h-7Zm1 1v3h5v-3ZM15 15h2v1h-2Z"/>
      <path fill="#fff4ef" d="M9 15h2v1H9Zm9 0h2v1h-2Z"/>
      <path fill="#634ca3" d="M10 24h12v2H10Zm3 2h3v4h-3Z"/>
    </>,
  },
  {
    hair: '#18485c', shine: '#2d7d8a', skin: '#b97157', shirt: '#7ac4ff', shade: '#396da7',
    accessory: <>
      <path fill="#211931" d="M6 12V7h2V4h3V2h5V0h5v3h2v2h2v2h1v5Z"/>
      <path fill="#ea525d" d="M7 11V8h2V5h3V3h8v1h2v2h2v2h1v3Z"/>
      <path fill="#ff936f" d="M7 8h18v3H7Zm10-7h3v2h-3Z"/>
      <path fill="#ffe19a" d="M19 8h3v3h-3Z"/>
    </>,
  },
  {
    hair: '#50294e', shine: '#9b4d72', skin: '#ffc598', shirt: '#ff8db1', shade: '#b34878',
    accessory: <>
      <path fill="#211931" d="M6 11V2h4v2h3v3H9v4Zm20 0V2h-4v2h-3v3h4v4Z"/>
      <path fill="#ff8db1" d="M7 10V3h2v2h2v2H9v3Zm18 0V3h-2v2h-2v2h2v3ZM7 10h2v10H7Zm16 0h2v10h-2Z"/>
      <path fill="#ffe29c" d="M15 25h3v3h-3Z"/>
    </>,
  },
]

export function Portrait({ id }: { id: number }) {
  const { hair, shine, skin, shirt, shade, accessory } = looks[(id % looks.length + looks.length - 1) % looks.length]
  return <svg aria-hidden="true" viewBox="0 0 32 32" shapeRendering="crispEdges">
    <path fill="#191933" d="M4 32v-5h2v-3h4v-3H8v-2H6V9h2V6h3V4h10v2h3v3h2v10h-2v2h-2v3h4v3h2v5Z"/>
    <path fill={shirt} d="M5 31v-3h2v-3h4v-2h10v2h4v3h2v3Z"/>
    <path fill={shade} d="M8 27h2v4H8Zm14 0h2v4h-2ZM11 23h10v2h-3v2h-4v-2h-3Z"/>
    <path fill="#fff4d5" d="M12 26h1v3h-1Zm7 0h1v3h-1Z"/>
    <path fill={hair} d="M7 18v-8h2V7h3V5h8v2h3v3h2v8h-2v2H9v-2Z"/>
    <path fill={shine} d="M9 9V7h3V5h7v1h-6v2h-2v1Zm5-1h3v1h-3Z"/>
    <path fill={skin} d="M9 13h3v1h3v-2h6v2h2v5h-2v2h-2v1h-6v-1h-2v-2H9Z"/>
    <path fill="#211b37" d="M11 15h2v3h-2Zm8 0h2v3h-2Z"/>
    <path fill="#ff8175" d="M9 18h3v1H9Zm11 0h3v1h-3Z"/>
    <path fill="#a74453" d="M15 19h2v1h-2Z"/>
    {accessory}
    <path fill={skin} d="M7 31v-2h4v1h1v1Zm13 0v-1h1v-1h4v2Z"/>
  </svg>
}

const skyline = [22, 14, 26, 38, 21, 16, 31, 19, 24, 13, 33, 23, 36, 17, 24, 14, 27, 18, 35, 29, 16, 22, 31, 15, 24, 37, 20, 28, 11, 23]

const studio = <div aria-hidden="true" className="room-studio">
  <svg className="room-city" viewBox="0 0 540 90" preserveAspectRatio="xMidYMax slice" shapeRendering="crispEdges">
    {Array.from({ length: 76 }, (_, i) => <rect key={i} x={i * 127 % 540} y={i * i * 7 % 59} width="1" height="1" fill={i % 3 ? '#bebff7' : '#fff2cb'}/>)}
    <path fill="#fff3c7" d="M126 21h1v5h-1Zm-2 2h5v1h-5ZM249 12h1v5h-1Zm-2 2h5v1h-5Zm39 19h1v5h-1Zm-2 2h5v1h-5ZM397 22h1v5h-1Zm-2 2h5v1h-5Z"/>
    <path fill="#edb5e6" opacity=".45" d="M85 56h29v-2h16v-2h23v2h9v2h20v1H85ZM169 41h22v-2h8v-2h14v2h9v2h14v1h-67Zm129 6h9v-2h21v-2h18v2h14v2h28v1h-90Zm110 8h30v-2h25v2h10v1h-65Z"/>
    {skyline.map((height, i) => <g key={i} transform={`translate(${i * 18} ${90 - height})`}>
      <path fill="#7567a5" d="M-6 5h12v34H-6Z"/>
      {height > 30 && <>
        <path fill="#373568" d="M4 0v-4h3v-8h1v8h4v4Z"/>
        <path fill="#ff9e91" d="M7-12h1v2H7Z"/>
      </>}
      <rect width="16" height={height} fill={i % 2 ? '#39336a' : '#2b2a55'}/>
      <path fill="#9789dc" d="M2 3h2v2H2Zm5 0h2v2H7Zm5 5h2v2h-2Zm-10 5h2v2H2Zm5 5h2v2H7Zm5 5h2v2h-2Z"/>
      <path fill="#ffcd8d" transform={i % 3 ? 'translate(16) scale(-1 1)' : undefined} d="M2 8h2v2H2Zm5 5h2v2H7Zm5 5h2v2h-2ZM2 23h2v2H2Zm5 5h2v2H7Z"/>
    </g>)}
  </svg>
  <svg className="room-moon" viewBox="0 0 24 24" shapeRendering="crispEdges">
    <path fill="#fff1b5" d="M12 2H8v1H6v2H4v2H3v3H2v5h1v2h1v2h2v1h2v1h3v1h4v-1h3v-1h2v-2h1v-2h1v-2h-2v1h-3v1h-4v-1h-2v-1H9v-2H8V7h1V5h1V4h2Z"/>
    <path fill="#fff8cd" d="M18 3h1v5h-1Zm-2 2h5v1h-5Z"/>
  </svg>
  <i className="room-light"/><i className="room-light"/>
  <svg className="room-books" viewBox="0 0 38 26" shapeRendering="crispEdges">
    <path fill="#191932" d="M0 26v-5h3v-5h19v5h2v5Z"/>
    <path fill="#cb657a" d="M4 17h17v3H4Z"/><path fill="#6862ac" d="M1 22h22v3H1Z"/>
    <path fill="#ecb48c" d="M6 18h15v1H6Zm-3 5h20v1H3Z"/>
    <path fill="#ffca82" d="M26 17h9v2h3v5h-3v2h-9Zm9 3v3h2v-3Z" fillRule="evenodd"/>
    <path fill="#fff0c8" d="M27 18h2v6h-2Zm3-3v-3h-2V9h1v2h2v4Z"/>
  </svg>
  <svg className="room-plant" viewBox="0 0 26 29" shapeRendering="crispEdges">
    <path fill="#237477" d="M12 21v-5H7v-2H4v-3H2V6h5v2h3v3h2V3h2v14h2v-4h3v-2h6v4h-3v2h-4v2h-4v2Z"/>
    <path fill="#69d4aa" d="M12 10V7h-2V1h4v3h2v6Zm4 2V8h2V6h4v4h-3v2ZM2 8V6h5v2h2v2H6V8Z"/>
    <path fill="#bd5c60" d="M6 19h15v4h-2v6H8v-6H6Z"/>
    <path fill="#ffa26d" d="M6 19h15v2H6Zm3 4h3v5H9Z"/>
  </svg>
</div>

export type Member = { id: number; name: string; action: string; href: string }

export function Room({ members, focus }: { members: Member[]; focus?: number | null }) {
  return <div className="team-room">
    {studio}
    <div className="room-crew">
      {members.map(member => <a key={member.id} className="room-member" href={member.href}
        data-focus={member.id === focus} title={`${member.name} · ${member.action}`}>
        <span className="room-person"><Portrait id={member.id}/></span>
        <span className="room-name">{member.name}</span>
        <span className="room-action">{member.action}</span>
      </a>)}
      {!members.length && <span className="room-vacant">暂无成员执行或发言</span>}
    </div>
  </div>
}
