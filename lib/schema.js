// Structured-output schemas and a small validator covering exactly the JSON
// Schema subset the DSH structured-output runtime enforces (type, oneOf,
// properties, required, additionalProperties, items, enum, const). Extra
// constraints such as non-empty strings live in semantic validators because
// the host's `assertObjectJsonSchema` rejects unknown keywords.

export const str = (description = '') => ({ type: 'string', ...(description ? { description } : {}) })
export const bool = (description = '') => ({ type: 'boolean', ...(description ? { description } : {}) })
export const int = (description = '') => ({ type: 'integer', ...(description ? { description } : {}) })
export const arr = (items, description = '') => ({ type: 'array', items, ...(description ? { description } : {}) })
export const enumOf = (values, description = '') => ({ type: 'string', enum: [...values], ...(description ? { description } : {}) })
export const obj = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})

export const FACT_KINDS = ['statistic', 'date', 'name', 'term', 'quotation', 'conclusion', 'other']
export const SEVERITIES = ['blocking', 'major', 'minor']
export const CONSISTENCY_CATEGORIES = ['fact', 'logic', 'structure', 'terminology', 'format', 'style']
export const DRIFT_TYPES = ['number', 'quote', 'citation', 'entity', 'claim', 'hedging', 'fact', 'other']

export const caseAnalysisSchema = obj({
  accessible: bool('是否实际读到范文内容；无法访问时必须为 false'),
  genreFeatures: arr(str(), '体裁特征'),
  structureMoves: arr(str(), '结构推进方式，只描述结构功能'),
  transitions: arr(str(), '过渡与衔接手法'),
  tone: arr(str(), '语气与叙述视角'),
  formatFeatures: arr(str(), '格式特征（标题、小标题、列表、篇幅节奏等）'),
  evidence: arr(obj({ point: str('结构/风格判断'), location: str('案例中的定位，如“第2段开头”') })),
  applicability: str('哪些做法可借鉴到当前主题，哪些不可照搬'),
})

export const caseScoutSchema = obj({
  status: enumOf(['ok', 'unavailable']),
  note: str('检索情况；不可用或无结果时说明原因'),
  cases: arr(obj({ title: str(), url: str(), reason: str() })),
})

const factCandidateFields = {
  statement: str('可独立引用的事实陈述，保留限定条件与口径'),
  quote: str('来源中的逐字原文依据（尽量短而完整）'),
  location: str('来源定位：文件名+段落/行号，或网页小节'),
  kind: enumOf(FACT_KINDS),
}

export const sourceFactsSchema = obj({
  status: enumOf(['ok', 'unavailable'], '来源是否成功读取'),
  note: str('读取情况说明；不可用时说明原因'),
  facts: arr(obj(factCandidateFields)),
})

export const researchFactsSchema = obj({
  status: enumOf(['ok', 'unavailable']),
  note: str('检索情况说明；无联网工具或检索失败时标 unavailable'),
  facts: arr(obj({ ...factCandidateFields, sourceUrl: str('可访问的 http(s) 来源链接') })),
})

export const verificationSchema = obj({
  results: arr(obj({
    factId: str('待核事实编号'),
    verdict: enumOf(['verified', 'unverified', 'conflicting'], '只有原文直接支持陈述才可标 verified'),
    reason: str('核验依据或未通过原因'),
  })),
})

export const outlineDraftSchema = obj({
  title: str('文章标题'),
  thesis: str('全文中心主旨（一到两句）'),
  units: arr(obj({
    title: str('本段小标题/功能名'),
    goal: str('本段要完成的写作目标'),
    keyPoints: arr(str(), '本段必须覆盖的要点，按顺序'),
    factIds: arr(str(), '本段需要引用的事实编号，只能取自已核验事实'),
    targetWords: int('本段目标字数'),
    transitionFromPrevious: str('如何承接上一段；首段可写“无”'),
  }), '按顺序排列的段落单元'),
})

export const outlineReviewSchema = obj({
  verdict: enumOf(['pass', 'revise']),
  summary: str('总体判断'),
  issues: arr(obj({
    severity: enumOf(SEVERITIES),
    problem: str('具体问题'),
    suggestion: str('可执行的修改建议'),
  })),
})

export const writerOutputSchema = obj({
  text: str('本段最终正文（Markdown 段落，不含小标题）'),
  usedFactIds: arr(str(), '正文实际使用的事实编号'),
  endingSummary: str('本段结尾摘要：不超过80字，供下一段衔接'),
  newTerms: arr(obj({ term: str(), definition: str() }), '本段首次引入的术语及简短定义'),
  openIssues: arr(str(), '本段遗留的未决问题或缺口；没有则空数组'),
})

export const unitReviewSchema = obj({
  verdict: enumOf(['pass', 'revise']),
  summary: str(),
  issues: arr(obj({
    severity: enumOf(SEVERITIES),
    problem: str(),
    suggestion: str(),
  })),
})

export const unitReviewBatchSchema = obj({
  reviews: arr(obj({
    unitId: str('对应输入的段落编号'),
    verdict: enumOf(['pass', 'revise']),
    summary: str(),
    issues: arr(obj({
      severity: enumOf(SEVERITIES),
      problem: str(),
      suggestion: str(),
    })),
  }), '窗口内每段一条独立审阅结果；不得缺项、重复或添加其他编号'),
})

export const consistencySchema = obj({
  verdict: enumOf(['pass', 'revise']),
  summary: str(),
  issues: arr(obj({
    severity: enumOf(SEVERITIES),
    category: enumOf(CONSISTENCY_CATEGORIES),
    unitId: str('问题所在段落编号（U01…），跨段问题写 GLOBAL'),
    quote: str('问题原文证据；无具体原文时写空字符串'),
    problem: str(),
    suggestion: str(),
  })),
})

export const revisionsSchema = obj({
  revisions: arr(obj({ unitId: str(), revisedText: str(), changeSummary: str() })),
})

export const polishSchema = obj({
  polishedText: str('润色后的完整段落正文，不得增删事实或小标题'),
  changes: arr(str(), '只描述表达层面的改动'),
  meaningPreserved: bool('是否确信未改变事实、数字、专名、引文、论断强度与限定条件'),
})

export const windowPolishSchema = obj({
  polished: arr(obj({
    unitId: str('对应输入的段落编号'),
    polishedText: str('该段润色后的完整正文，不得增删事实或小标题'),
    changes: arr(str(), '只描述表达层面的改动'),
    meaningPreserved: bool('是否确信未改变事实、数字、专名、引文、论断强度与限定条件'),
  }), '窗口内每段一条润色结果；不得缺项、重复或添加其他编号'),
})

export const fidelitySchema = obj({
  verdict: enumOf(['pass', 'fail']),
  summary: str(),
  drifts: arr(obj({
    type: enumOf(DRIFT_TYPES),
    original: str('润色前原文片段'),
    polished: str('润色后对应片段；缺失则空字符串'),
    problem: str(),
  })),
})

export const windowFidelitySchema = obj({
  reviews: arr(obj({
    unitId: str('对应输入的段落编号'),
    verdict: enumOf(['pass', 'fail']),
    summary: str(),
    drifts: arr(obj({
      type: enumOf(DRIFT_TYPES),
      original: str('润色前原文片段'),
      polished: str('润色后对应片段；缺失则空字符串'),
      problem: str(),
    })),
  }), '窗口内每个候选稿一条独立保真结果；不得缺项、重复或添加其他编号'),
})

export const smootherSchema = obj({
  replacements: arr(obj({ unitId: str(), polishedText: str(), changeSummary: str() })),
})

export const assetSelectionSchema = obj({
  selections: arr(obj({
    ref: str('从本次资产目录中原样复制的引用（scope:id@version）；没有合适的就返回空数组'),
    reason: str('简短说明该资产为何适合当前任务/段落/阶段，不超过 240 字'),
  }), '本次选中的资产；最多 autoMax 项，没有合适资产时为空数组'),
})

/**
 * Validate a value against the enforced schema subset.
 * @returns {string[]} human-readable violations; [] means valid.
 */
export function validateAgainst(schema, value, path = '$') {
  const errors = []
  if (!schema || typeof schema !== 'object') return errors
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((s) => validateAgainst(s, value, path).length === 0).length
    if (matches !== 1) errors.push(`${path} 必须恰好匹配一个 oneOf 分支`)
    return errors
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    errors.push(`${path} 必须等于 ${JSON.stringify(schema.const)}`)
    return errors
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path} 取值不在允许列表：${JSON.stringify(schema.enum)}`)
    return errors
  }
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        errors.push(`${path} 必须是对象`)
        return errors
      }
      const props = schema.properties ?? {}
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) errors.push(`${path}.${key} 缺失`)
      }
      for (const [key, v] of Object.entries(value)) {
        if (Object.hasOwn(props, key)) {
          errors.push(...validateAgainst(props[key], v, `${path}.${key}`))
        } else if (schema.additionalProperties === false) {
          errors.push(`${path}.${key} 不允许出现`)
        }
      }
      break
    }
    case 'array': {
      if (!Array.isArray(value)) {
        errors.push(`${path} 必须是数组`)
        return errors
      }
      if (schema.items) {
        value.forEach((item, i) => errors.push(...validateAgainst(schema.items, item, `${path}[${i}]`)))
      }
      break
    }
    case 'string':
      if (typeof value !== 'string') errors.push(`${path} 必须是字符串`)
      break
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${path} 必须是布尔值`)
      break
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) errors.push(`${path} 必须是整数`)
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path} 必须是有限数字`)
      break
    case 'null':
      if (value !== null) errors.push(`${path} 必须是 null`)
      break
    default:
      break
  }
  return errors
}
