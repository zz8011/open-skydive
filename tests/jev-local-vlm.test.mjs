import test from 'node:test'
import assert from 'node:assert/strict'
import { devNull } from 'node:os'
import { readFileSync } from 'node:fs'
import { loadConfig, defaultVisionSlot, selectModel } from '../desktop/config.mjs'
import { buildDeciders, configureExecution, decisionProvider } from '../desktop/decision-provider.mjs'
import { jevClient, normalizeJevUrl, queryJev } from '../desktop/jev-decision.mjs'
import { createGoalVerifier, nativeGoalVerifier, planWithGoalCheck } from '../desktop/goal-check.mjs'
import {
  checkReplan,
  checkRisk,
  checkStep,
  confirmListSelection,
  createDecider,
  decideSpeech,
  decisionReviewer,
  locateTarget,
} from '../desktop/dual-brain.mjs'
import { planChatVision } from '../desktop/chat-vision.mjs'

const signal = new AbortController().signal
const IMAGE = 'data:image/jpeg;base64,' + readFileSync(new URL('./note.jpg', import.meta.url)).toString('base64')
const reply = (answers) => Response.json({ answers, usage: { input_tokens: 10, output_tokens: 2 } })
const choiceAns = (choice, probabilities) => ({ type: 'choice', choice, probabilities })

test('JEV_BASE_URL normalizes origin, /v1, and /v1/systemone without duplicate suffixes', () => {
  const expected = 'http://192.168.5.111:42171/v1/systemone'
  for (const raw of [
    'http://192.168.5.111:42171',
    'http://192.168.5.111:42171/',
    'http://192.168.5.111:42171/v1',
    'http://192.168.5.111:42171/v1/',
    'http://192.168.5.111:42171/v1/systemone',
    'http://192.168.5.111:42171/v1/systemone/',
  ]) {
    assert.equal(normalizeJevUrl(raw).href, expected)
    assert.equal(loadConfig(devNull, { JEV_BASE_URL: raw }).jevUrl.href, expected)
  }
  assert.equal(
    normalizeJevUrl('https://custom.example/proxy/v1').href,
    'https://custom.example/proxy/v1/systemone',
  )
  assert.throws(() => normalizeJevUrl('ftp://192.168.5.111/v1'), /HTTP/)
  assert.throws(() => normalizeJevUrl('http://user:pass@192.168.5.111/v1'), /HTTP/)
  assert.throws(() => normalizeJevUrl('http://192.168.5.111/v1?x=1'), /HTTP/)

  // Invalid JEV_BASE_URL fails closed for jev without breaking unrelated deciders.
  const badJev = loadConfig(devNull, {
    JEV_BASE_URL: 'not-a-url',
    TYPESAFE_API_KEY: 'official-secret',
    SKYDIVE_DUAL_DECIDER: 'jev',
    SKYDIVE_GOAL_DECIDER: 'jev',
  })
  assert.equal(jevClient(badJev), null)
  assert.equal(decisionProvider(badJev), null)
  assert.equal(createGoalVerifier(badJev), null)
  assert.equal(decisionProvider(loadConfig(devNull, { JEV_BASE_URL: 'not-a-url' })).name, 'Valen')
})

test('Jev enforces private-network keyless allowlist and credential isolation boundary', async () => {
  // Loopback and private IPs (RFC1918, CGNAT/Tailscale, IPv6 ULA/link-local, ::ffff:) permit keyless access.
  for (const base of [
    'http://127.0.0.1:42171',
    'http://localhost:42171/v1',
    'http://[::1]:42171/v1/systemone',
    'http://10.0.0.5:42171',
    'http://172.16.8.12:42171',
    'http://192.168.5.111:42171/v1/systemone',
    'http://100.64.12.34:42171',
    'http://[fd00::1]:42171',
    'http://[fe80::1]:42171',
    'http://[::ffff:192.168.5.111]:42171',
  ]) {
    const cfg = loadConfig(devNull, {
      JEV_BASE_URL: base,
      TYPESAFE_API_KEY: 'official-must-never-leak',
      SKYDIVE_DUAL_DECIDER: 'jev',
      SKYDIVE_GOAL_DECIDER: 'jev',
    })
    const client = jevClient(cfg)
    assert.ok(client, base)
    let seenHeaders, seenUrl
    await client.post({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, async (u, init) => {
      seenUrl = u
      seenHeaders = init.headers
      return reply({})
    })
    assert.equal(seenUrl, normalizeJevUrl(base).href)
    assert.equal(seenHeaders.Authorization, undefined)
    assert.doesNotMatch(JSON.stringify(seenHeaders), /official-must-never-leak/)
  }

  // Public or hostname endpoints require JEV_API_KEY and never borrow TYPESAFE_API_KEY.
  for (const publicUrl of [
    'https://custom.example/v1/systemone',
    'http://model.lan:42171',
    'http://8.8.8.8:42171',
    'http://172.32.0.1:42171',
    'http://100.128.0.1:42171',
  ]) {
    const unkeyed = loadConfig(devNull, {
      JEV_BASE_URL: publicUrl,
      TYPESAFE_API_KEY: 'official-must-never-leak',
      SKYDIVE_DUAL_DECIDER: 'jev',
      SKYDIVE_GOAL_DECIDER: 'jev',
      DEEPSEEK_API_KEY: 'ds-key',
    })
    assert.equal(jevClient(unkeyed), null, publicUrl)
    assert.equal(decisionProvider(unkeyed), null, publicUrl)
    assert.equal(createGoalVerifier(unkeyed), null, publicUrl)
    assert.throws(
      () => configureExecution({ mode: 'vision', modelSlot: 'deepseek', brain: 'dual' }, unkeyed, buildDeciders(unkeyed), true),
      /JEV_API_KEY/,
    )

    const keyed = loadConfig(devNull, {
      JEV_BASE_URL: publicUrl,
      JEV_API_KEY: 'custom-jev-secret',
      TYPESAFE_API_KEY: 'official-must-never-leak',
      SKYDIVE_DUAL_DECIDER: 'jev',
    })
    const client = jevClient(keyed)
    assert.ok(client)
    let auth
    await client.post({ method: 'POST', headers: {}, body: '{}' }, async (_u, init) => {
      auth = init.headers.Authorization
      return reply({})
    })
    assert.equal(auth, 'Bearer custom-jev-secret')
  }

  // Pure intranet offline stack (VLM + local text-only Jev, zero cloud keys) configures cleanly.
  const offline = loadConfig(devNull, {
    CHAT_BASE_URL: 'http://192.168.5.111:42170/v1',
    CHAT_MODEL: 'Qwen4-35B-A3B',
    CHAT_DISABLE_THINKING: '1',
    SKYDIVE_DUAL_DECIDER: 'jev',
    SKYDIVE_GOAL_DECIDER: 'jev',
    JEV_BASE_URL: 'http://192.168.5.111:42171/v1/systemone',
    JEV_MODEL: 'plumb-4b-v5-q8',
    JEV_TEXT_ONLY: '1',
  })
  assert.equal(defaultVisionSlot(offline), 'chat')
  const deciders = buildDeciders(offline)
  assert.equal(deciders.fastProvider?.endpoint, 'http://192.168.5.111:42171')
  assert.equal(deciders.fastProvider?.model, 'plumb-4b-v5-q8')
  assert.equal(deciders.fastProvider?.textOnly, true)
  assert.equal(deciders.goalVerifier?.endpoint, 'http://192.168.5.111:42171')
  const settings = configureExecution({ mode: 'vision', brain: 'dual', desktop: true }, offline, deciders, true)
  assert.equal(settings.modelSlot, 'chat')
  assert.equal(settings.brain, 'dual')
  assert.equal(settings.fastDecision, true)

  // Local OPENAI_BASE_URL + local JEV_BASE_URL without cloud keys is recognized by decision-provider without TYPESAFE_API_KEY error.
  const openaiLocalJev = loadConfig(devNull, {
    OPENAI_BASE_URL: 'http://192.168.5.111:42170/v1',
    SKYDIVE_DUAL_DECIDER: 'jev',
    JEV_BASE_URL: 'http://192.168.5.111:42171/v1/systemone',
  })
  assert.equal(decisionProvider(openaiLocalJev)?.endpoint, 'http://192.168.5.111:42171')
})

test('JEV_TEXT_ONLY=1 strips images/box questions and keeps pure-text decisions on Jev', async () => {
  const cfg = loadConfig(devNull, {
    SKYDIVE_DUAL_DECIDER: 'jev',
    SKYDIVE_GOAL_DECIDER: 'jev',
    JEV_BASE_URL: 'http://192.168.5.111:42171',
    JEV_MODEL: 'plumb-4b-v5-q8',
    JEV_TEXT_ONLY: 'true',
  })
  const client = jevClient(cfg)
  assert.equal(client.textOnly, true)

  const seenBodies = []
  const seenHeaders = []
  const transport = async (_url, init) => {
    seenHeaders.push(init.headers)
    const parsed = JSON.parse(init.body)
    seenBodies.push(parsed)
    const answers = {}
    for (const [name, q] of Object.entries(parsed.questions)) {
      if (name === 'addressed_to_agent') answers[name] = choiceAns('addressed', { addressed: 0.95, background: 0.03, unknown: 0.02 })
      else if (name === 'intent_complete') answers[name] = choiceAns('ready', { ready: 0.95, wait: 0.03, unknown: 0.02 })
      else if (name === 'speech_route') answers[name] = choiceAns('start', { start: 0.95, revise: 0.01, pause: 0.01, stop: 0.01, resume: 0.01, unknown: 0.01 })
      else if (name === 'risk') {
        const keys = Object.keys(q.criteria)
        answers[name] = choiceAns(
          'low',
          Object.fromEntries(keys.map((k) => [k, k === 'low' ? 0.95 : 0.05 / (keys.length - 1)])),
        )
      }
      else if (name === 'goal_status') answers[name] = choiceAns('complete', { complete: 0.98, incomplete: 0.01, unknown: 0.01 })
      else if (name === 'target') {
        const first = Object.keys(q.criteria)[0]
        answers[name] = choiceAns(first, Object.fromEntries(Object.keys(q.criteria).map((k, i) => [k, i === 0 ? 0.95 : 0.05 / (Object.keys(q.criteria).length - 1)])))
      }
    }
    return reply(answers)
  }

  // Direct queryJev with image + choice + bbox omits assets, TypeSafe-Danger-Zone-Images, and box questions.
  const direct = await queryJev(
    client,
    {
      image: IMAGE,
      text: 'Click Save',
      questions: [
        { name: 'risk', type: 'choice', instructions: 'Risk?', choices: [{ value: 'low' }, { value: 'needs_review' }] },
        { name: 'target_bbox', type: 'bbox', image: 0, instructions: 'Locate Save' },
      ],
    },
    signal,
    transport,
  )
  assert.equal(direct.answers.length, 1)
  assert.equal(direct.answers[0].choice, 'low')
  assert.equal(seenHeaders[0]['TypeSafe-Danger-Zone-Images'], undefined)
  assert.equal(seenHeaders[0].Authorization, undefined)
  assert.equal(seenBodies[0].assets, undefined)
  assert.deepEqual(Object.keys(seenBodies[0].questions), ['risk'])

  // Box-only queryJev sends 0 HTTP requests and returns empty answers cleanly.
  let boxCalls = 0
  const boxOnly = await queryJev(
    client,
    { image: IMAGE, questions: [{ name: 'target_bbox', type: 'bbox', image: 0, instructions: 'Locate' }] },
    signal,
    async () => {
      boxCalls++
      return reply({})
    },
  )
  assert.equal(boxCalls, 0)
  assert.deepEqual(boxOnly, { answers: [], usage: undefined })

  // Speech routing, risk, OCR/canvas goal verification, and candidate selection all work via Jev.
  const deciders = buildDeciders(cfg, { send: transport })
  const speech = await decideSpeech(deciders.fastDecider, { speech: { text: '打开设置', stage: 'final' } }, signal)
  assert.deepEqual(speech, { addressed: 'addressed', complete: 'ready', route: 'start' })

  const risk = await checkRisk(deciders.fastDecider, {
    action: { name: 'click', x: 100, y: 200 },
    scene: { state: { ocrRows: [['Search']] }, frame: IMAGE },
    signal,
  })
  assert.equal(risk, 'low')

  const ocrGoal = await deciders.goalVerifier.decide(
    { goal: 'Open Settings', visibleState: { ocrRows: [['Settings', 'Active']] } },
    signal,
    transport,
  )
  assert.equal(ocrGoal.choice, 'complete')

  const target = await locateTarget(deciders.fastDecider, {
    task: { goal: 'Choose Sunset' },
    frame: IMAGE,
    controls: { dusk: { x: 200, y: 300 }, sea: { x: 100, y: 300 } },
    signal,
  })
  assert.deepEqual(target, { point: { id: 'dusk', name: 'Sunset', role: 'button', x: 200, y: 300 } })

  for (const body of seenBodies) {
    assert.equal(body.assets, undefined)
    for (const q of Object.values(body.questions)) assert.notEqual(q.type, 'box')
  }
})

test('JEV_TEXT_ONLY=1 safely skips visual-only checks and falls back to VLM without errors', async () => {
  const cfg = loadConfig(devNull, {
    SKYDIVE_DUAL_DECIDER: 'jev',
    SKYDIVE_GOAL_DECIDER: 'jev',
    JEV_BASE_URL: 'http://192.168.5.111:42171',
    JEV_MODEL: 'plumb-4b-v5-q8',
    JEV_TEXT_ONLY: '1',
  })

  let jevCalls = 0
  const transport = async () => {
    jevCalls++
    throw Error('400 unsupported question type box')
  }
  const deciders = buildDeciders(cfg, { send: transport })

  // 1. Desktop bbox-only target review skips Jev and delegates to VLM visualReviewer fallback.
  let fallbackCalls = 0
  const review = decisionReviewer(
    deciders.fastDecider,
    { goal: 'Click Submit' },
    IMAGE,
    null,
    async (click) => {
      fallbackCalls++
      assert.equal(click.x, 420)
    },
    null,
    signal,
  )
  await review({ name: 'click', x: 420, y: 310 }, signal)
  assert.equal(jevCalls, 0)
  assert.equal(fallbackCalls, 1)

  // 2. Pure screenshot goal verification (no OCR/canvas text) skips Jev and delegates to VLM verifyScreenGoal fallback.
  let screenVerifyCalls = 0
  const done = await planWithGoalCheck({
    verifier: deciders.fastGoalVerifier,
    task: { goal: 'Open the dialog', canVerifyGoal: () => true },
    visibleState: { latestScreenAttached: true, lastAction: 'click' },
    image: IMAGE,
    signal,
    outcome: { observation: { current: { latestScreenAttached: true } }, effect: 'Dialog opens' },
    plan: async () => [{ name: 'done', text: 'Completed' }],
    fallback: async () => {
      screenVerifyCalls++
      return true
    },
  })
  assert.equal(jevCalls, 0)
  assert.equal(screenVerifyCalls, 1)
  assert.equal(done[0].name, 'done')

  // 3. confirmListSelection, checkStep, and checkReplan skip Jev cleanly when only visual state exists.
  assert.equal(
    await confirmListSelection(deciders.fastDecider, {
      label: 'Inbox',
      action: { name: 'click', x: 100, y: 200 },
      frame: IMAGE,
      signal,
    }),
    false,
  )
  assert.equal(
    await checkStep(deciders.fastDecider, {
      action: { name: 'click', x: 100, y: 200 },
      effect: 'Opens',
      before: { state: {} },
      current: { state: {}, frame: IMAGE },
      signal,
    }),
    'unknown',
  )
  assert.equal(
    await checkReplan(deciders.fastDecider, {
      goal: 'Click Inbox',
      action: { name: 'click', x: 100, y: 200 },
      planned: { state: {} },
      current: { state: { latestScreenAttached: true }, frame: IMAGE },
      signal,
    }),
    'unknown',
  )
  assert.equal(jevCalls, 0)
})

test('CHAT_DISABLE_THINKING=1 passes chat_template_kwargs.enable_thinking=false and preserves existing kwargs', async () => {
  const onCfg = loadConfig(devNull, {
    CHAT_BASE_URL: 'http://192.168.5.111:42170/v1',
    CHAT_MODEL: 'Qwen4-35B-A3B',
    CHAT_DISABLE_THINKING: '1',
  })
  const providerOn = selectModel(onCfg, 'chat')
  assert.equal(providerOn.disableThinking, true)

  let sentOn
  await planChatVision(
    { ...providerOn, chat_template_kwargs: { add_generation_prompt: true, enable_thinking: true } },
    { goal: 'Click Save', config: { desktop: true }, history: [], memory: [], rounds: 1 },
    IMAGE,
    signal,
    async (_url, init) => {
      sentOn = JSON.parse(init.body)
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"done","text":"ok"}]}' } }],
      })
    },
  )
  assert.deepEqual(sentOn.chat_template_kwargs, {
    add_generation_prompt: true,
    enable_thinking: false,
  })

  // Unset or 0/false leaves request body completely untouched (no chat_template_kwargs).
  for (const val of [undefined, '0', 'false']) {
    const offCfg = loadConfig(devNull, {
      CHAT_BASE_URL: 'http://192.168.5.111:42170/v1',
      CHAT_MODEL: 'Qwen4-35B-A3B',
      ...(val !== undefined && { CHAT_DISABLE_THINKING: val }),
    })
    let sentOff
    await planChatVision(
      selectModel(offCfg, 'chat'),
      { goal: 'Click Save', config: { desktop: true }, history: [], memory: [], rounds: 1 },
      IMAGE,
      signal,
      async (_url, init) => {
        sentOff = JSON.parse(init.body)
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"done","text":"ok"}]}' } }],
        })
      },
    )
    assert.equal(Object.hasOwn(sentOff, 'chat_template_kwargs'), false)
  }
})

test('default non-text-only Jev, Valen, and DeepSeek behavior has zero regression', async () => {
  const officialCfg = loadConfig(devNull, {
    SKYDIVE_DUAL_DECIDER: 'jev',
    TYPESAFE_API_KEY: 'official-key',
  })
  const officialClient = jevClient(officialCfg)
  assert.equal(officialClient.textOnly, undefined)
  let seenHeaders, seenBody, seenUrl
  const res = await queryJev(
    officialClient,
    {
      image: IMAGE,
      text: 'open menu',
      questions: [{ name: 'target_bbox', type: 'bbox', image: 0, instructions: 'Locate' }],
    },
    signal,
    async (u, init) => {
      seenUrl = u
      seenHeaders = init.headers
      seenBody = JSON.parse(init.body)
      return reply({
        target_bbox: { type: 'box', box: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 }, confidence: 0.9 },
        target_bbox_visible: { type: 'noul', noul: 0.99 },
      })
    },
  )
  assert.equal(seenUrl, 'https://api.typesafe.ai/v1/systemone')
  assert.equal(seenHeaders.Authorization, 'Bearer official-key')
  assert.equal(seenHeaders['TypeSafe-Danger-Zone-Images'], 'true')
  assert.ok(seenBody.assets)
  assert.equal(seenBody.questions.target_bbox.type, 'box')
  assert.equal(res.answers[0].type, 'bbox')

  const valenCfg = loadConfig(devNull, { DEEPSEEK_API_KEY: 'ds-key' })
  assert.equal(defaultVisionSlot(valenCfg), 'deepseek')
  assert.equal(decisionProvider(valenCfg)?.name, 'Valen')
})
