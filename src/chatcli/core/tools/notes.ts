/**
 * CHAT-CLI Notes & Domain-Scoped Capability Resolver (notes.ts)
 *
 * Deterministic resolution pipeline:
 *  1. Select capability catalog for active domain (+ shared system capabilities)
 *  2. Normalize + tokenize UserInput
 *  3. Explicit match on name and trigger_terms
 *  4. Overlap score against description / instructions
 *  5. Filter below relevance threshold
 *  6. Sort score desc, tie-break by name asc
 *  7. Bound count by max_capabilities
 */
import type { CapabilityDTO, DomainQuickCommand } from '../contracts.ts';

export interface ResolveConfig {
  threshold: number;
  max_capabilities: number;
}

export const DEFAULT_RESOLVE_CONFIG: ResolveConfig = {
  threshold: 1,
  max_capabilities: 5,
};

export const SHARED_CAPABILITIES: CapabilityDTO[] = [
  {
    name: 'workspace.domain',
    domain: 'shared',
    description: 'Switch reusable ChatCLI-Studio domain templates (media, healthcare, finance, education) and UI theme.',
    trigger_terms: ['domain', 'healthcare', 'y tế', 'finance', 'tài chính', 'education', 'giáo dục', 'media', 'dark', 'light', 'theme', 'giao diện'],
    instructions: 'Preserve API architecture when switching between business domains.',
  },
  {
    name: 'workspace.export',
    domain: 'shared',
    description: 'Export deliverables (4K MP4 / DICOM / PDF), JSON backups, and session Markdown reports.',
    trigger_terms: ['export', 'xuất', 'render', '4k', 'mp4', 'dicom', 'pdf', 'report', 'báo cáo', 'backup'],
    instructions: 'Exclude all secrets/API keys from exported artifacts.',
  },
  {
    name: 'system.control',
    domain: 'shared',
    description: 'Emergency stop all motion, inspect virtual workspace files, run diagnostic checks, and manage execution plans.',
    trigger_terms: ['stop', 'dừng', 'plan', 'kế hoạch', 'fs', 'file', 'ls', 'list', 'status', 'trạng thái', 'reset', 'spec', 'module', 'modules', 'loi', 'error', 'diag', 'scan', 'audit'],
    instructions: 'Emergency stop halts recording, livestreaming, and playback immediately.',
  },
];

export const DOMAIN_CAPABILITIES: Record<string, CapabilityDTO[]> = {
  media: [
    {
      name: 'camera.capture',
      domain: 'media',
      description: 'Start or stop recording, take snapshots, and switch photo/video capture modes on the active camera.',
      trigger_terms: ['quay', 'record', 'dừng quay', 'stop rec', 'chụp', 'snapshot', 'photo', 'video', 'acquire'],
      instructions: 'Verify device connection first. Use camera.record.start / camera.record.stop / camera.snapshot.',
    },
    {
      name: 'camera.gimbal',
      domain: 'media',
      description: 'Control 3-axis gimbal pan, tilt, recenter, and Follow / Tilt Locked / FPV stabilization modes.',
      trigger_terms: ['gimbal', 'pan', 'tilt', 'về giữa', 'về tâm', 'recenter', 'fpv', 'follow', 'xoay'],
      instructions: 'Apply bounded pan (-45..45) and tilt (-30..30). Recenter on emergency stop.',
    },
    {
      name: 'camera.optics',
      domain: 'media',
      description: 'Adjust optical/digital zoom, ISO sensitivity, EV exposure compensation, and Kelvin white balance.',
      trigger_terms: ['zoom', 'iso', 'ev', 'wb', 'kelvin', 'phơi sáng', 'sáng', 'exposure', 'sắc nét'],
      instructions: 'Clamp zoom 1.0–4.0, EV -2.0..+2.0, Kelvin 2800–7500K.',
    },
    {
      name: 'editor.timeline',
      domain: 'media',
      description: 'Manage timeline playback, seeking, splitting clips, speed adjustments, and deleting segments.',
      trigger_terms: ['timeline', 'split', 'cắt', 'xóa', 'delete', 'speed', 'tốc độ', 'play', 'pause', 'chỉnh sửa'],
      instructions: 'Ensure a valid clip is selected before split/speed/delete.',
    },
    {
      name: 'editor.color_fx',
      domain: 'media',
      description: 'Apply cinematic LUT presets, filters, color grading sliders, and audio gain adjustments.',
      trigger_terms: ['màu', 'color', 'lut', 'filter', 'warm', 'noir', 'teal', 'vivid', 'audio', 'âm thanh', 'volume'],
      instructions: 'Map preset names strictly to active domain filters.',
    },
  ],
  healthcare: [
    {
      name: 'healthcare.triage',
      domain: 'healthcare',
      description: 'Score patient symptom urgency deterministically (ESI 1–5 local checklist; non-diagnostic).',
      trigger_terms: ['triage', 'phan loai', 'urgent', 'cap cuu', 'esi', 'symptom', 'trieu chung'],
      instructions: 'Output structured ESI checklist only. Always include non-diagnostic notice.',
    },
    {
      name: 'healthcare.vitals',
      domain: 'healthcare',
      description: 'Evaluate HR, SpO2, BP, and temperature readings against standard adult reference thresholds.',
      trigger_terms: ['vitals', 'sinh hieu', 'spo2', 'bpm', 'hr', 'nhiet do', 'huyet ap', 'temp'],
      instructions: 'Flag out-of-range values with [WARN] or [ERR] lines on stderr.',
    },
    {
      name: 'healthcare.dicom',
      domain: 'healthcare',
      description: 'Inspect local DICOM study metadata headers (modality, slices, anonymization check).',
      trigger_terms: ['dicom', 'ct', 'mri', 'xray', 'xquang', 'modality', 'study', 'anh y te'],
      instructions: 'Confirm PHI anonymization before export.',
    },
  ],
  finance: [
    {
      name: 'finance.ledger',
      domain: 'finance',
      description: 'Audit double-entry ledger balance, detect unbalanced batches, and summarize cashflow.',
      trigger_terms: ['ledger', 'so cai', 'balance', 'can doi', 'debit', 'credit', 'cashflow', 'dong tien'],
      instructions: 'Verify sum(debit) === sum(credit) strictly before marking OK.',
    },
    {
      name: 'finance.risk',
      domain: 'finance',
      description: 'Evaluate position concentration, drawdown limit, and VaR threshold flags locally.',
      trigger_terms: ['risk', 'rui ro', 'var', 'drawdown', 'limit', 'han muc', 'exposure'],
      instructions: 'Emit [WARN] when exposure exceeds policy threshold.',
    },
    {
      name: 'finance.portfolio',
      domain: 'finance',
      description: 'Summarize asset allocation weights and rebalancing drift from target ratios.',
      trigger_terms: ['portfolio', 'danh muc', 'allocation', 'phan bo', 'rebalance', 'tai san'],
      instructions: 'Compute exact weight drift in percentage points.',
    },
  ],
  education: [
    {
      name: 'education.rubric',
      domain: 'education',
      description: 'Compute weighted rubric score and structured criterion breakdown for a submission.',
      trigger_terms: ['rubric', 'cham diem', 'grade', 'score', 'diem', 'tieu chi', 'assessment'],
      instructions: 'Report per-criterion score and normalized total out of 100.',
    },
    {
      name: 'education.quiz',
      domain: 'education',
      description: 'Generate a structured practice quiz blueprint for a topic and difficulty level.',
      trigger_terms: ['quiz', 'cau hoi', 'de thi', 'bai tap', 'practice', 'on tap'],
      instructions: 'Return question slots, Bloom level, and answer key structure.',
    },
    {
      name: 'education.lesson',
      domain: 'education',
      description: 'Outline a time-boxed lesson plan with objectives, segments, and checkpoints.',
      trigger_terms: ['lesson', 'giao an', 'bai giang', 'syllabus', 'outline', 'ke hoach day'],
      instructions: 'Keep total segment minutes equal to requested duration.',
    },
  ],
};

export const DOMAIN_QUICK_COMMANDS: Record<string, DomainQuickCommand[]> = {
  media: [
    { label: 'Modules + Errors', cmd: 'liệt kê toàn bộ module của hệ tìm lỗi', description: 'Inventory 17 modules and run diagnostics' },
    { label: '!modules', cmd: '!modules', description: 'List runtime modules' },
    { label: '!diag', cmd: '!diag', description: 'Run live runtime audit' },
    { label: 'Quay + Zoom 2x', cmd: 'quay rồi zoom 2x', description: 'Multi-step capture + optics plan' },
    { label: 'Warm LUT', cmd: 'chỉnh màu warm', description: 'Apply Warm Cinematic LUT' },
    { label: '!status', cmd: '!status', description: 'Inspect Studio snapshot' },
  ],
  healthcare: [
    { label: 'Modules + Errors', cmd: 'liệt kê toàn bộ module của hệ tìm lỗi', description: 'Inventory modules and run diagnostics' },
    { label: 'Vitals Check', cmd: '/healthcare.vitals.check hr=112 spo2=94 temp=38.4', description: 'Check adult vital sign thresholds' },
    { label: 'Triage ESI', cmd: '/healthcare.triage.score hr=112 spo2=94 pain=7', description: 'Score urgency checklist' },
    { label: 'DICOM Audit', cmd: '/healthcare.dicom.inspect modality=CT slices=128 anonymized=true', description: 'Verify DICOM header & PHI mask' },
    { label: '!diag', cmd: '!diag', description: 'Run live runtime audit' },
  ],
  finance: [
    { label: 'Modules + Errors', cmd: 'liệt kê toàn bộ module của hệ tìm lỗi', description: 'Inventory modules and run diagnostics' },
    { label: 'Ledger Audit', cmd: '/finance.ledger.audit debit=125000 credit=125000 entries=14', description: 'Verify debit/credit balance' },
    { label: 'Risk Check', cmd: '/finance.risk.evaluate exposure=32 drawdown=6.5 limit=25', description: 'Evaluate concentration & drawdown' },
    { label: 'Portfolio', cmd: '/finance.portfolio.summary equity=65 bond=25 cash=10', description: 'Check allocation drift vs 60/30/10' },
    { label: '!diag', cmd: '!diag', description: 'Run live runtime audit' },
  ],
  education: [
    { label: 'Modules + Errors', cmd: 'liệt kê toàn bộ module của hệ tìm lỗi', description: 'Inventory modules and run diagnostics' },
    { label: 'Rubric Grade', cmd: '/education.rubric.grade logic=90 clarity=85 completeness=80', description: 'Calculate weighted rubric score' },
    { label: 'Quiz Plan', cmd: '/education.quiz.generate topic=WebXR count=5 level=medium', description: 'Build quiz blueprint' },
    { label: 'Lesson Plan', cmd: '/education.lesson.outline topic=SpatialUI minutes=45', description: 'Time-boxed lesson outline' },
    { label: '!diag', cmd: '!diag', description: 'Run live runtime audit' },
  ],
};

// Backwards-compatible flat list (media + shared)
export const STUDIO_CAPABILITIES: CapabilityDTO[] = [
  ...DOMAIN_CAPABILITIES.media,
  ...SHARED_CAPABILITIES,
];

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9._\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text: string): string[] {
  return normalize(text)
    .split(' ')
    .filter((t) => t.length >= 2);
}

export function getQuickCommandsForDomain(domain?: string): DomainQuickCommand[] {
  const key = domain && DOMAIN_QUICK_COMMANDS[domain] ? domain : 'media';
  return DOMAIN_QUICK_COMMANDS[key].map((q) => ({ ...q }));
}

export function readCapabilities(domain?: string): CapabilityDTO[] {
  const key = domain && DOMAIN_CAPABILITIES[domain] ? domain : 'media';
  return [...DOMAIN_CAPABILITIES[key], ...SHARED_CAPABILITIES].map((c) => ({
    ...c,
    trigger_terms: [...c.trigger_terms],
  }));
}

export function resolveCapabilities(
  userInput: string,
  corpus?: CapabilityDTO[],
  config: ResolveConfig = DEFAULT_RESOLVE_CONFIG,
  domain?: string
): CapabilityDTO[] {
  const activeCorpus = corpus ?? readCapabilities(domain);
  const normInput = normalize(userInput);
  if (!normInput) return [];
  const inputTokens = new Set(tokenize(userInput));

  const scored: CapabilityDTO[] = [];
  for (const cap of activeCorpus) {
    let score = 0;

    // Explicit match on capability name
    const normName = normalize(cap.name);
    if (normInput.includes(normName)) score += 6;
    for (const part of tokenize(cap.name)) {
      if (inputTokens.has(part)) score += 2;
    }

    // Explicit match on trigger terms
    for (const term of cap.trigger_terms) {
      const nt = normalize(term);
      if (nt && normInput.includes(nt)) {
        score += nt.includes(' ') ? 4 : 3;
      }
    }

    // Term overlap with description & instructions
    const docTokens = new Set([...tokenize(cap.description), ...tokenize(cap.instructions)]);
    for (const tok of inputTokens) {
      if (docTokens.has(tok)) score += 1;
    }

    if (score >= config.threshold) {
      scored.push({ ...cap, score });
    }
  }

  scored.sort((a, b) => {
    const diff = (b.score ?? 0) - (a.score ?? 0);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });

  return scored.slice(0, config.max_capabilities);
}
