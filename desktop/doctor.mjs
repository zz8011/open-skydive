import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isLoopbackUrl, isPrivateNetworkUrl } from './chat-vision.mjs'
import { tesseractEnv } from './ocr.mjs'
import { modelFiles } from './speech.mjs'
import { detectLinuxBackend, probeHyprlandIpc, probeWaylandVirtualPointer } from './wayland.mjs'

const execFileAsync = promisify(execFile)

export const MAC_SETTINGS_URLS = Object.freeze({
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
})

function checkNode(version = process.versions.node) {
  const [major, minor] = String(version).split('.').map(Number)
  const ok = major > 22 || (major === 22 && minor >= 12)
  return {
    id: 'node',
    label: 'Node.js',
    status: ok ? 'ok' : 'missing',
    detail: `v${version}`,
    fix: ok ? '' : 'Install Node.js 22.12 or newer.',
  }
}

async function checkTesseract(exec, env, platform) {
  try {
    const { stdout } = await exec('tesseract', ['--list-langs'], {
      timeout: 3000,
      windowsHide: true,
      env: tesseractEnv(env, platform),
    })
    const langs = String(stdout)
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('List of available'))
    const hasEng = langs.includes('eng')
    const hasZh = langs.includes('chi_sim')
    return {
      id: 'tesseract',
      label: 'Local OCR (Tesseract)',
      status: hasEng ? 'ok' : 'warn',
      detail: langs.length ? `langs: ${langs.slice(0, 6).join(', ')}${langs.length > 6 ? '…' : ''}` : 'installed',
      fix: hasEng
        ? hasZh
          ? ''
          : 'Optional: install chi_sim and set SKYDIVE_OCR_LANG=eng+chi_sim for Chinese OCR.'
        : 'Install the English Tesseract language pack (eng).',
    }
  } catch {
    return {
      id: 'tesseract',
      label: 'Local OCR (Tesseract)',
      status: 'warn',
      detail: 'not found on PATH (optional)',
      fix: 'Install Tesseract for quoted label clicks and text-only OCR mode.',
    }
  }
}

async function checkWaylandTool(exec, env, cmd, id, label, fix) {
  const toolEnv = env?.PATH ? { PATH: env.PATH } : {}
  try {
    await exec(cmd, ['-h'], {
      timeout: 3000,
      windowsHide: true,
      env: toolEnv,
    })
    return { id, label, status: 'ok', detail: 'installed', fix: '' }
  } catch (err) {
    // Some CLI tools (e.g. wtype 0.4) exit non-zero on -h while printing usage or option errors.
    const output = String(err?.stderr || err?.stdout || '')
    if (
      err?.code !== 'ENOENT' &&
      err?.code !== 'EACCES' &&
      !err?.killed &&
      typeof err?.code === 'number' &&
      /usage|wtype|grim|missing argument|unknown option|invalid option/i.test(output)
    ) {
      return { id, label, status: 'ok', detail: 'installed', fix: '' }
    }
    return {
      id,
      label,
      status: 'warn',
      detail: 'not found on PATH',
      fix,
    }
  }
}

async function checkLinuxWayland(env, exec, { probeWayland, probeHyprland }) {
  const [vp, grim, wtype, hypr] = await Promise.all([
    probeWayland({ env }),
    checkWaylandTool(
      exec,
      env,
      'grim',
      'wayland-capture',
      'Wayland Screenshot (grim)',
      'Install grim (e.g. pacman -S grim or apt install grim) for Wayland screenshots.',
    ),
    checkWaylandTool(
      exec,
      env,
      'wtype',
      'wayland-keyboard',
      'Wayland Keyboard (wtype)',
      'Install wtype (e.g. pacman -S wtype or apt install wtype) for Wayland keyboard and Unicode input.',
    ),
    probeHyprland({ env, exec }),
  ])

  const pointerCheck = vp.ok
    ? {
        id: 'wayland-pointer',
        label: 'Wayland Virtual Pointer',
        status: 'ok',
        detail: `zwlr_virtual_pointer_manager_v1 v${vp.version} ready`,
        fix: '',
      }
    : {
        id: 'wayland-pointer',
        label: 'Wayland Virtual Pointer',
        status: 'warn',
        detail: vp.detail || 'Wayland virtual pointer unavailable',
        fix:
          vp.reason === 'unsupported'
            ? 'Native Wayland pointer control requires a wlroots/Hyprland compositor exposing zwlr_virtual_pointer_manager_v1.'
            : 'Verify WAYLAND_DISPLAY and XDG_RUNTIME_DIR point to an active Wayland compositor socket.',
      }

  const hyprCheck = hypr.ok
    ? {
        id: 'wayland-hyprland',
        label: 'Hyprland IPC',
        status: 'ok',
        detail: `connected (${hypr.monitorsCount} monitor${hypr.monitorsCount === 1 ? '' : 's'})`,
        fix: '',
      }
    : {
        id: 'wayland-hyprland',
        label: 'Hyprland IPC',
        status: 'warn',
        detail:
          hypr.reason === 'not_hyprland'
            ? 'not detected (non-Hyprland Wayland compositor)'
            : `IPC unreachable (${hypr.detail})`,
        fix:
          hypr.reason === 'not_hyprland'
            ? 'Window focus tracking and real-time pointer takeover require Hyprland IPC.'
            : 'Verify HYPRLAND_INSTANCE_SIGNATURE and XDG_RUNTIME_DIR match the active Hyprland session.',
      }

  const ready = vp.ok && grim.status === 'ok' && wtype.status === 'ok'
  const parts = []
  if (env.XDG_SESSION_TYPE === 'wayland') parts.push('XDG_SESSION_TYPE=wayland')
  if (env.WAYLAND_DISPLAY) parts.push(`WAYLAND_DISPLAY=${env.WAYLAND_DISPLAY}`)
  if (env.DISPLAY) parts.push(`DISPLAY=${env.DISPLAY}`)
  const missing = []
  if (!vp.ok) missing.push('zwlr_virtual_pointer_manager_v1')
  if (grim.status !== 'ok') missing.push('grim')
  if (wtype.status !== 'ok') missing.push('wtype')

  const displayCheck = {
    id: 'display',
    label: 'Linux Display',
    status: ready ? 'ok' : 'warn',
    detail: ready
      ? `Wayland native (${parts.join(', ')})`
      : `Wayland session (${parts.join(', ') || 'socket unavailable'})`,
    fix: ready
      ? ''
      : `Native Wayland control needs ${missing.join(', ')}; practice canvas works without them.`,
  }

  return [displayCheck, pointerCheck, grim, wtype, hyprCheck]
}

async function checkPlatformPermissions(platform, env, systemPreferences, arch, exec, probes) {
  if (platform === 'darwin') {
    if (systemPreferences) {
      const trusted = Boolean(systemPreferences.isTrustedAccessibilityClient?.(false))
      const screen = systemPreferences.getMediaAccessStatus?.('screen') || 'unknown'
      const mic = systemPreferences.getMediaAccessStatus?.('microphone') || 'unknown'
      return [
        {
          id: 'accessibility',
          label: 'macOS Accessibility',
          status: trusted ? 'ok' : 'missing',
          detail: trusted ? 'granted' : 'not granted',
          fix: trusted ? '' : 'Enable Open Skydive in System Settings → Privacy & Security → Accessibility.',
          settingsUrl: MAC_SETTINGS_URLS.accessibility,
        },
        {
          id: 'screen',
          label: 'macOS Screen Recording',
          status: screen === 'granted' ? 'ok' : 'missing',
          detail: screen,
          fix: screen === 'granted' ? '' : 'Enable Open Skydive in System Settings → Privacy & Security → Screen Recording.',
          settingsUrl: MAC_SETTINGS_URLS.screen,
        },
        {
          id: 'microphone',
          label: 'macOS Microphone',
          status: mic === 'granted' ? 'ok' : 'warn',
          detail: mic,
          fix: mic === 'granted' ? '' : 'Optional: allow Microphone access for voice input.',
          settingsUrl: MAC_SETTINGS_URLS.microphone,
        },
      ]
    }
    return [
      {
        id: 'macos',
        label: 'macOS Permissions',
        status: 'warn',
        detail: 'check inside the desktop app',
        fix: 'Grant Accessibility & Screen Recording (and Microphone for voice) in System Settings → Privacy & Security.',
        settingsUrl: MAC_SETTINGS_URLS.accessibility,
      },
    ]
  }
  if (platform === 'linux') {
    if (detectLinuxBackend(env) === 'wayland') {
      return checkLinuxWayland(env, exec, probes)
    }
    const ok = Boolean(env.DISPLAY)
    return [
      {
        id: 'display',
        label: 'Linux Display',
        status: ok ? 'ok' : 'warn',
        detail: ok ? `X11 (${env.DISPLAY})` : 'no DISPLAY set',
        fix: ok ? '' : 'Desktop control requires an X11 or supported Wayland session; practice canvas works without it.',
      },
    ]
  }
  if (platform === 'win32') {
    const ok = arch === 'x64' || arch === 'arm64'
    return [
      {
        id: 'display',
        label: 'Desktop Driver',
        status: ok ? 'ok' : 'warn',
        detail: ok ? `Windows Win32 driver (${arch})` : `unsupported Windows architecture (${arch})`,
        fix: ok
          ? ''
          : 'Windows desktop control requires 64-bit Windows (x64 or arm64); practice canvas works without it.',
      },
    ]
  }
  return [
    {
      id: 'display',
      label: 'Desktop Driver',
      status: 'warn',
      detail: `unsupported (${platform})`,
      fix: '',
    },
  ]
}

function checkModels(config) {
  const ready = []
  if (config?.deepseekKey) ready.push('DeepSeek Vision')
  if (config?.anthropicKey) ready.push(`Anthropic (${config.anthropicModel || 'claude-sonnet-4-5'})`)
  if (config?.chatUrl && (config.chatKey || isLoopbackUrl(config.chatUrl) || isPrivateNetworkUrl(config.chatUrl)))
    ready.push(`Chat (${config.chatModel || 'local'} @ ${config.chatUrl.origin})`)
  if (config?.token) ready.push(`Responses (${config.model})`)
  if (config?.valenUrl) ready.push(`Valen (${config.valenModel || 'valen-2b'})`)
  return {
    id: 'models',
    label: 'Configured Models',
    status: ready.length ? 'ok' : 'warn',
    detail: ready.length ? ready.join(', ') : 'local commands only',
    fix: ready.length ? '' : 'Use built-in Valen-Decision or connect a provider in Settings.',
  }
}

export async function runDoctor({
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.versions.node,
  env = process.env,
  systemPreferences = null,
  config = null,
  exec = execFileAsync,
  checkVoice = modelFiles,
  probeWayland = probeWaylandVirtualPointer,
  probeHyprland = probeHyprlandIpc,
} = {}) {
  const voiceReady = Boolean(checkVoice(config?.voicePath || env.SKYDIVE_ASR_DIR))
  const checks = [
    checkNode(nodeVersion),
    ...(await checkPlatformPermissions(platform, env, systemPreferences, arch, exec, {
      probeWayland,
      probeHyprland,
    })),
    await checkTesseract(exec, env, platform),
    {
      id: 'speech',
      label: 'Offline Speech Pack',
      status: voiceReady ? 'ok' : 'warn',
      detail: voiceReady ? 'Sherpa-ONNX (Mandarin & English) ready' : 'not installed (optional)',
      fix: voiceReady ? '' : 'Run `npm run voice:install` or click Settings → Download speech pack.',
    },
    checkModels(config),
  ]
  const ok = checks.every((c) => c.status !== 'missing')
  return { ok, platform, checks }
}
