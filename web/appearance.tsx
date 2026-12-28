import { useEffect, useState } from 'react'
import { Check, Moon, Sun, SunMoon } from 'lucide-react'

const modes = [
  ['system', '跟随系统', SunMoon],
  ['light', '浅色', Sun],
  ['dark', '深色', Moon],
] as const

export function Appearance() {
  const root = document.documentElement
  const [theme, setTheme] = useState(root.dataset.theme)
  const [, label, Icon] = modes.find(([key]) => key === theme) ?? modes[0]
  function apply(key: string) {
    root.dataset.theme = key
    setTheme(key)
  }
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === 'switchboard.theme') apply(event.newValue ?? 'system')
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  return (
    <>
      <button
        className="quiet appearance"
        popoverTarget="themes"
        aria-label={`外观：${label}`}
        title={`切换外观 · ${label}`}
      >
        <Icon />
      </button>
      <div id="themes" popover="auto" role="group" aria-label="外观">
        <strong>外观</strong>
        <div>
          {modes.map(([key, name, Mode]) => (
            <button
              key={key}
              popoverTarget="themes"
              popoverTargetAction="hide"
              aria-pressed={name === label}
              onClick={() => {
                apply(key)
                try {
                  localStorage.setItem('switchboard.theme', key)
                } catch {
                  // 禁止站点存储时，仍可在本页切换。
                }
              }}
            >
              <span className={`sample ${key}`} aria-hidden="true">
                {name === label && <Check />}
              </span>
              <Mode />
              {name}
            </button>
          ))}
        </div>
      </div>
    </>
  )
}
