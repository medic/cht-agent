import { withProgress } from '../utils/progress';
/**
 * Research Supervisor
 *
 * Orchestrates the research phase:
 * 1. Documentation Search Agent - searches CHT docs via Kapa.AI
 * 2. Context Analysis Agent - analyzes past implementations
 * 3. Generates orchestration plan for development phase
 */

import { StateGraph, END, START, Annotation } from '@langchain/langgraph';
import {
  IssueTemplate,
  ResearchState,
  ResearchFindings,
  ContextAnalysisResult,
  OrchestrationPlan,
  CodeContext,
  CodeContextFindings,
} from '../types';
import { DocumentationSearchAgent } from '../agents/documentation-search-agent';
import { CodeContextAgent } from '../agents/code-context-agent';
import { ContextAnalysisAgent } from '../agents/context-analysis-agent';
import { LLMProvider, createLLMProviderFromEnv } from '../llm';
import { observeStep, observeNode, observeGeneration, fromLLMResponse, type TraceRoot } from '../observability';
import { TodoTracker, createSupervisorTodoTracker } from '../utils/todo-tracker';

// Define the state annotation for type safety
const ResearchStateAnnotation = Annotation.Root({
  messages: Annotation<ResearchState['messages']>({
    reducer: (_current, update) => [..._current, ...update],
    default: () => [],
  }),
  issue: Annotation<IssueTemplate | undefined>({
    reducer: (_current, update) => update ?? _current,
    default: () => undefined,
  }),
  researchFindings: Annotation<ResearchFindings | undefined>({
    reducer: (_current, update) => update ?? _current,
    default: () => undefined,
  }),
  codeContextFindings: Annotation<CodeContextFindings | undefined>({
    reducer: (_current, update) => update ?? _current,
    default: () => undefined,
  }),
  contextAnalysis: Annotation<ContextAnalysisResult | undefined>({
    reducer: (_current, update) => update ?? _current,
    default: () => undefined,
  }),
  orchestrationPlan: Annotation<OrchestrationPlan | undefined>({
    reducer: (_current, update) => update ?? _current,
    default: () => undefined,
  }),
  currentPhase: Annotation<ResearchState['currentPhase']>({
    reducer: (_current, update) => update,
    default: () => 'init' as const,
  }),
  errors: Annotation<string[]>({
    reducer: (_current, update) => [..._current, ...update],
    default: () => [],
  }),
});

/**
 * Pull bullet-point lines from a markdown section, stripping leading
 * whitespace and the `-` / `*` markers. Returns just the bullet text.
 */
function formatSuccessRate(rate: number | null): string {
  if (rate === null) return 'N/A (no historical data)';
  return `${(rate * 100).toFixed(0)}%`;
}

function logResearchStart(issue: IssueTemplate, additionalContext?: string): void {
  console.log('\n========================================');
  console.log('RESEARCH SUPERVISOR - Starting Research Phase');
  console.log('========================================');
  console.log(`Issue: ${issue.issue.title}`);
  console.log(`Domain: ${issue.issue.technical_context.domain}`);
  console.log(`Components: ${issue.issue.technical_context.components.join(', ') || 'None specified'}`);
  if (additionalContext) console.log(`Additional Context: ${additionalContext}`);
  console.log('========================================\n');
}

function buildInitialResearchState(
  issue: IssueTemplate,
  additionalContext?: string,
): typeof ResearchStateAnnotation.State {
  const messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string; timestamp: string }> = [
    {
      role: 'user',
      content: `Research issue: ${issue.issue.title}`,
      timestamp: new Date().toISOString(),
    },
  ];
  if (additionalContext) {
    messages.push({
      role: 'system',
      content: `Additional context from human feedback: ${additionalContext}`,
      timestamp: new Date().toISOString(),
    });
  }
  return {
    messages,
    issue,
    researchFindings: undefined,
    codeContextFindings: undefined,
    contextAnalysis: undefined,
    orchestrationPlan: undefined,
    currentPhase: 'init',
    errors: [],
  };
}

function handleResearchError(
  error: unknown,
  initialState: typeof ResearchStateAnnotation.State,
): typeof ResearchStateAnnotation.State {
  const errorMessage = error instanceof Error ? error.message : 'Unknown error during graph execution';
  console.error('\n========================================');
  console.error('RESEARCH SUPERVISOR - Error during execution');
  console.error('========================================');
  console.error(`Error: ${errorMessage}`);
  console.error('========================================\n');
  return { ...initialState, currentPhase: 'error', errors: [errorMessage] };
}

function logResearchComplete(result: typeof ResearchStateAnnotation.State): void {
  console.log('\n========================================');
  console.log('RESEARCH SUPERVISOR - Research Phase Complete');
  console.log('========================================');
  console.log(`Final Phase: ${result.currentPhase}`);
  console.log(`Errors: ${result.errors.length}`);
  if (result.errors.length > 0) {
    console.log(`Error details: ${result.errors.join(', ')}`);
  }
  console.log('========================================\n');
}

function logCodeContextUsage(codeContext: { codeSnippets: unknown[] } | null | undefined): void {
  if (codeContext) {
    console.log(
      `[Research Supervisor] Using ${codeContext.codeSnippets.length} code snippets from context analysis`
    );
  } else {
    console.log('[Research Supervisor] No code context available from context analysis');
  }
}

/**
 * Explain why the code architecture section has no insights. A failed fetch and
 * a search that genuinely found nothing both yield zero insights, so the plan
 * has to say which one happened - otherwise the two are indistinguishable once
 * the run is over.
 */
function describeCodeContextGap(codeContextFindings?: CodeContextFindings): string {
  if (!codeContextFindings) {
    return 'unavailable (code context search did not complete)';
  }

  if (codeContextFindings.warnings.length > 0) {
    return `unavailable (${codeContextFindings.warnings.join('; ')})`;
  }

  return 'none returned for this issue';
}

/**
 * Explain why the code snippet section is empty. A null `codeContext` is not an
 * empty result: `gatherDomainContext` returns null only when no cht-core
 * checkout was found or the domain has no component mapping, and both are
 * configuration faults worth naming. `cli/research.ts` never checks for the
 * path, so a research-only run on an unconfigured machine reaches this branch
 * without anything else reporting it.
 */
function describeCodeSnippetGap(codeContext?: CodeContext | null): string {
  if (!codeContext) {
    return 'unavailable (no cht-core checkout found, or no component mapping for this domain)';
  }

  return 'none matched this issue';
}

/**
 * Repos, confidence and warnings from the code context search. Rendered even
 * when no insights came back, so a failed fetch still reports itself.
 */
function formatCodeContextProvenance(codeContextFindings: CodeContextFindings): string {
  const warnings =
    codeContextFindings.warnings.length > 0
      ? `\n**Warnings**: ${codeContextFindings.warnings.join(', ')}`
      : '';

  return `**Repos Analyzed**: ${codeContextFindings.relevantRepos.join(', ')}
**Confidence**: ${(codeContextFindings.confidence * 100).toFixed(0)}%${warnings}`;
}

function collectBulletText(section: string): string[] {
  return section
    .split('\n')
    .filter(line => line.trim().startsWith('-') || line.trim().startsWith('*'))
    .map(line => line.replace(/^[\s\-*]+/, '').trim())
    .filter(line => line.length > 0);
}

type ResearchGraphState = typeof ResearchStateAnnotation.State;

function retrieverInput(state: ResearchGraphState): Record<string, unknown> | undefined {
  const issue = state.issue?.issue;
  return issue && { title: issue.title, domain: issue.technical_context.domain, components: issue.technical_context.components };
}

/** The inputs the plan-generation methods share, bundled into one object. */
interface PlanContext {
  issue: IssueTemplate;
  findings: ResearchFindings;
  analysis: ContextAnalysisResult;
  codeContext?: CodeContext | null;
  codeContextFindings?: CodeContextFindings;
}

export class ResearchSupervisor {
  private readonly graph: ReturnType<typeof this.buildGraph>;
  private readonly docSearchAgent: DocumentationSearchAgent;
  private readonly codeContextAgent: CodeContextAgent;
  private readonly contextAgent: ContextAnalysisAgent;
  private readonly llm: LLMProvider;
  private readonly todos: TodoTracker;

  constructor(options: { modelName?: string; useMockMCP?: boolean; llmProvider?: LLMProvider } = {}) {
    this.docSearchAgent = new DocumentationSearchAgent({
      useMockMCP: options.useMockMCP,
    });

    this.codeContextAgent = new CodeContextAgent({
      modelName: options.modelName,
      useMockMCP: options.useMockMCP,
    });

    this.contextAgent = new ContextAnalysisAgent({
      modelName: options.modelName,
    });

    // Use provided LLM provider or create from environment
    // Supports both API mode (ANTHROPIC_API_KEY) and CLI mode (LLM_PROVIDER=claude-cli)
    this.llm = options.llmProvider || createLLMProviderFromEnv();

    this.todos = createSupervisorTodoTracker('Research');

    this.graph = this.buildGraph();
  }

  /**
   * Build the LangGraph workflow
   */
  private buildGraph() {
    const workflow = new StateGraph(ResearchStateAnnotation)
      // Define nodes
      .addNode('documentationSearch', observeNode({ name: 'documentation-search', asType: 'retriever', input: retrieverInput }, (state: ResearchGraphState) => this.documentationSearchNode(state)))
      .addNode('codeContextSearch', observeNode({ name: 'code-context-search', asType: 'retriever', input: retrieverInput }, (state: ResearchGraphState) => this.codeContextSearchNode(state)))
      .addNode('analyzeContext', observeNode({ name: 'context-analysis', asType: 'retriever', input: retrieverInput }, (state: ResearchGraphState) => this.contextAnalysisNode(state)))
      .addNode('generatePlan', observeNode({ name: 'generate-plan', asType: 'chain' }, this.generatePlanNode.bind(this)))

      // Define edges
      .addEdge(START, 'documentationSearch')
      .addEdge('documentationSearch', 'codeContextSearch')
      .addEdge('codeContextSearch', 'analyzeContext')
      .addEdge('analyzeContext', 'generatePlan')
      .addEdge('generatePlan', END);

    return workflow.compile();
  }

  /**
   * Node: Documentation Search
   */
  private async documentationSearchNode(state: typeof ResearchStateAnnotation.State) {
    console.log('\n=== DOCUMENTATION SEARCH NODE ===');

    const todoId = 'research-1';
    this.todos.start(todoId);

    if (!state.issue) {
      this.todos.fail(todoId, 'No issue provided');
      return {
        errors: ['No issue provided for documentation search'],
        currentPhase: 'init' as const,
      };
    }

    try {
      const { issue } = state;
      const findings = await withProgress('Searching documentation', () => this.docSearchAgent.search(issue), { step: 1, total: 4 });
      this.todos.complete(todoId);

      return {
        researchFindings: findings,
        currentPhase: 'code-context' as const,
        messages: [
          {
            role: 'assistant' as const,
            content: `Documentation search completed. Found ${findings.documentationReferences.length} references.`,
            timestamp: new Date().toISOString(),
          },
        ],
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.todos.fail(todoId, errorMessage);
      return {
        errors: [`Documentation search failed: ${errorMessage}`],
        currentPhase: 'doc-search' as const,
      };
    }
  }

  /**
   * Node: Code Context Search (OpenDeepWiki)
   */
  private async codeContextSearchNode(state: typeof ResearchStateAnnotation.State) {
    console.log('\n=== CODE CONTEXT SEARCH NODE ===');

    const todoId = 'research-2';
    this.todos.start(todoId);

    if (!state.issue) {
      this.todos.fail(todoId, 'No issue provided');
      return {
        errors: ['No issue provided for code context search'],
        currentPhase: 'code-context' as const,
      };
    }

    try {
      const { issue } = state;
      const findings = await withProgress('Searching code context', () => this.codeContextAgent.search(issue), { step: 2, total: 4 });
      this.todos.complete(todoId);

      return {
        codeContextFindings: findings,
        currentPhase: 'context-analysis' as const,
        messages: [
          {
            role: 'assistant' as const,
            content: `Code context search completed. Found ${findings.architectureInsights.length} architecture insights.`,
            timestamp: new Date().toISOString(),
          },
        ],
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.todos.fail(todoId, errorMessage);
      return {
        errors: [`Code context search failed: ${errorMessage}`],
        currentPhase: 'code-context' as const,
      };
    }
  }

  /**
   * Node: Context Analysis
   */
  private async contextAnalysisNode(state: typeof ResearchStateAnnotation.State) {
    console.log('\n=== CONTEXT ANALYSIS NODE ===');

    const todoId = 'research-3';
    this.todos.start(todoId);

    if (!state.issue) {
      this.todos.fail(todoId, 'No issue provided');
      return {
        errors: ['No issue provided for context analysis'],
        currentPhase: 'context-analysis' as const,
      };
    }

    try {
      const { issue } = state;
      const analysis = await withProgress('Analyzing context', () => this.contextAgent.analyze(issue), { step: 3, total: 4 });
      this.todos.complete(todoId);

      return {
        contextAnalysis: analysis,
        currentPhase: 'plan-generation' as const,
        messages: [
          {
            role: 'assistant' as const,
            content: `Context analysis completed. Found ${analysis.similarContexts.length} similar issues.`,
            timestamp: new Date().toISOString(),
          },
        ],
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.todos.fail(todoId, errorMessage);
      return {
        errors: [`Context analysis failed: ${errorMessage}`],
        currentPhase: 'context-analysis' as const,
      };
    }
  }

  /**
   * Node: Generate Orchestration Plan
   */
  private async generatePlanNode(state: typeof ResearchStateAnnotation.State, step?: TraceRoot) {
    console.log('\n=== GENERATE PLAN NODE ===');
    const todoId = 'research-4';
    this.todos.start(todoId);

    if (!state.issue || !state.researchFindings || !state.contextAnalysis) {
      this.todos.fail(todoId, 'Missing required data');
      console.error('[Generate Plan Node] ERROR: Missing required state for plan generation');
      return {
        errors: ['Missing required data for plan generation'],
        currentPhase: 'plan-generation' as const,
      };
    }

    try {
      const codeContext = state.contextAnalysis.codeContext;
      logCodeContextUsage(codeContext);
      const { issue, researchFindings, contextAnalysis } = state;
      const plan = await withProgress(
        'Generating orchestration plan (LLM)',
        () => this.generateOrchestrationPlan({
          issue,
          findings: researchFindings,
          analysis: contextAnalysis,
          codeContext,
          codeContextFindings: state.codeContextFindings,
        }, step),
        { step: 4, total: 4 },
      );
      this.todos.complete(todoId);
      this.todos.printSummary();
      return {
        orchestrationPlan: plan,
        currentPhase: 'complete' as const,
        messages: [
          {
            role: 'assistant' as const,
            content: 'Orchestration plan generated successfully.',
            timestamp: new Date().toISOString(),
          },
        ],
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.todos.fail(todoId, errorMessage);
      this.todos.printSummary();
      console.error(`[Research Supervisor] Plan generation failed: ${errorMessage}`);
      return {
        errors: [`Plan generation failed: ${errorMessage}`],
        currentPhase: 'plan-generation' as const,
      };
    }
  }

  /**
   * Generate orchestration plan using Claude
   */
  private async generateOrchestrationPlan(ctx: PlanContext, step?: TraceRoot): Promise<OrchestrationPlan> {
    console.log('[Research Supervisor] Generating orchestration plan...');

    const prompt = this.buildPlanPrompt(ctx);

    const content = await observeGeneration(step, { name: 'orchestration-plan', model: this.llm.modelName, input: prompt }, async () => {
      const response = await this.llm.invoke(prompt);
      return fromLLMResponse(response, response.content);
    });

    // Parse the response into structured plan
    const plan = this.parsePlanResponse(content, ctx);

    console.log('[Research Supervisor] Plan generated successfully');
    return plan;
  }

  /**
   * Build prompt for plan generation
   */
  private buildPlanPrompt(ctx: PlanContext): string {
    const { issue, findings, analysis, codeContext, codeContextFindings } = ctx;
    const { issue: issueDetails } = issue;

    // Build code context section if available
    let codeContextSection = '';
    if (codeContext && codeContext.codeSnippets.length > 0) {
      codeContextSection = `
## CHT Core Code Context
The following code snippets are from the actual cht-core codebase for the "${codeContext.domain}" domain.
Use these to understand the existing patterns and where to make changes.

${codeContext.codeSnippets
    .map(
      (snippet) => `### ${snippet.filePath}
\`\`\`${snippet.language}
${snippet.content}
\`\`\``
    )
    .join('\n\n')}
`;
    } else {
      codeContextSection = `
## CHT Core Code Context
**Code Snippets**: ${describeCodeSnippetGap(codeContext)}
`;
    }

    // Build OpenDeepWiki code architecture section if available
    let codeArchitectureSection = '';
    if (codeContextFindings && codeContextFindings.architectureInsights.length > 0) {
      codeArchitectureSection = `
## Code Architecture Context
**Repos Analyzed**: ${codeContextFindings.relevantRepos.join(', ')}
**Architecture Insights**: ${codeContextFindings.architectureInsights.length}
${codeContextFindings.architectureInsights.map((insight) => `- **${insight.component}**: ${insight.description} (patterns: ${insight.patterns.join(', ')})`).join('\n')}

**Module Relationships**: ${codeContextFindings.moduleRelationships.length}
${codeContextFindings.moduleRelationships.map((rel) => `- ${rel.source} -> ${rel.target} (${rel.relationship}): ${rel.description}`).join('\n')}

**Confidence**: ${(codeContextFindings.confidence * 100).toFixed(0)}%
${codeContextFindings.warnings.length > 0 ? `\n**Warnings**: ${codeContextFindings.warnings.join(', ')}` : ''}
`;
    } else {
      const provenance = codeContextFindings
        ? `\n${formatCodeContextProvenance(codeContextFindings)}`
        : '';

      codeArchitectureSection = `
## Code Architecture Context
**Architecture Insights**: ${describeCodeContextGap(codeContextFindings)}${provenance}
`;
    }

    return `You are a CHT (Community Health Toolkit) development architect. Based on the research findings and actual codebase context, synthesize a concrete implementation plan with ACTIONABLE steps.

## Issue Details
**Title**: ${issueDetails.title}
**Type**: ${issueDetails.type}
**Priority**: ${issueDetails.priority}
**Domain**: ${issueDetails.technical_context.domain}
**Components**: ${issueDetails.technical_context.components.join(', ') || 'Not specified'}

**Description**:
${issueDetails.description}

**Requirements**:
${issueDetails.requirements.map((req, i) => `${i + 1}. ${req}`).join('\n')}

**Acceptance Criteria**:
${issueDetails.acceptance_criteria.map((criteria, i) => `${i + 1}. ${criteria}`).join('\n')}

**Constraints**:
${issueDetails.constraints.map((c, i) => `${i + 1}. ${c}`).join('\n') || 'None specified'}

## Documentation Research (from CHT docs)
${findings.suggestedApproaches.map((approach, i) => `${i + 1}. ${approach}`).join('\n')}

**Relevant Documentation**:
${findings.documentationReferences.slice(0, 10).map((ref) => `- ${ref.title}: ${ref.url}`).join('\n')}
${codeContextSection}${codeArchitectureSection}
## Context Analysis
**Similar Past Issues**: ${analysis.similarContexts.length}
**Reusable Patterns**: ${analysis.reusablePatterns.length}
**Historical Success Rate**: ${formatSuccessRate(analysis.historicalSuccessRate)}

## YOUR TASK

Based on the above research and CODE CONTEXT, provide:

### 1. IMPLEMENTATION APPROACH (3-5 bullet points)
Provide SPECIFIC, ACTIONABLE implementation steps based on the actual code you see above.
- Reference specific functions, classes, or patterns from the code context
- Each step should describe WHAT to do and WHERE in the codebase
- Example good approach: "Add a check for contact.muted in the canDisplay() method of contacts-content.component.ts"
- Example bad approach: "Muting is configured via app_settings.json" (this is a fact, not an action)

### 2. KEY FILES TO MODIFY
List the specific files from the code context that need changes.

### 3. IMPLEMENTATION PHASES
Break down into phases: Setup, Core Implementation, Testing, Documentation.

### 4. RISK FACTORS
What could go wrong or needs special attention?

Format your response with clear section headers (### IMPLEMENTATION APPROACH, ### KEY FILES, etc.) so it can be parsed.`;
  }

  /**
   * Parse Claude's response into structured plan
   */
  private parsePlanResponse(content: string, ctx: PlanContext): OrchestrationPlan {
    const { issue, findings, analysis, codeContextFindings } = ctx;
    // Extract implementation approach from Claude's response
    const recommendedApproach = this.extractImplementationApproach(content);

    // Extract key files from Claude's response
    const keyFiles = this.extractKeyFiles(content);

    // Build key findings - combine research stats with LLM-extracted files
    const keyFindings = [
      `${findings.documentationReferences.length} documentation references found`,
      `${analysis.similarContexts.length} similar past implementations identified`,
      analysis.historicalSuccessRate === null
        ? 'No historical data available'
        : `Historical success rate: ${(analysis.historicalSuccessRate * 100).toFixed(0)}%`,
      ...analysis.recommendations.slice(0, 2),
    ];

    // Add key files to findings if extracted
    if (keyFiles.length > 0) {
      keyFindings.push(`Key files to modify: ${keyFiles.slice(0, 3).join(', ')}`);
    }

    // Add code architecture insights from OpenDeepWiki if available
    if (codeContextFindings && codeContextFindings.architectureInsights.length > 0) {
      keyFindings.push(
        `${codeContextFindings.architectureInsights.length} code architecture insights from ${codeContextFindings.relevantRepos.join(', ')}`
      );
    }

    // Estimate complexity based on requirements and constraints
    const complexity = this.estimateComplexity(issue, analysis);

    // Build phases
    const phases = this.buildPhases(issue, findings, analysis);

    // Extract risk factors - combine heuristic with LLM-extracted
    const heuristicRisks = this.identifyRiskFactors(issue, findings, analysis, codeContextFindings);
    const llmRisks = this.extractRiskFactors(content);
    const riskFactors = [...new Set([...heuristicRisks, ...llmRisks])].slice(0, 5);

    return {
      summary: content.substring(0, 300) + '...', // First 300 chars as summary
      keyFindings,
      recommendedApproach,
      estimatedComplexity: complexity,
      phases,
      riskFactors,
      estimatedEffort: this.estimateEffort(complexity, phases.length),
    };
  }

  /**
   * Extract implementation approach from Claude's response
   * Looks for the "### IMPLEMENTATION APPROACH" section and extracts bullet points
   */
  private extractImplementationApproach(content: string): string {
    const fromSection = this.extractApproachFromSection(content);
    if (fromSection) return fromSection;
    const fromBullets = this.extractApproachFromAnyBullets(content);
    if (fromBullets) return fromBullets;
    return 'Follow CHT best practices and patterns from documentation';
  }

  /**
   * Try to pull the approach from the IMPLEMENTATION APPROACH section first,
   * either via bullet points or via the first meaningful line.
   */
  private extractApproachFromSection(content: string): string | undefined {
    const approachMatch = /###\s*(?:1\.\s*)?IMPLEMENTATION APPROACH[^\n]*\n([\s\S]*?)(?=###|$)/i.exec(content);
    if (!approachMatch) return undefined;
    const section = approachMatch[1].trim();
    const bullets = collectBulletText(section);
    if (bullets.length > 0) return bullets.slice(0, 3).join('; ');
    const firstLine = section.split('\n').find(line => line.trim().length > 20);
    return firstLine?.trim();
  }

  /** Fallback: any numbered list / bullet anywhere in the response. */
  private extractApproachFromAnyBullets(content: string): string | undefined {
    const bulletMatch = content.match(/(?:^|\n)\s*[-*]\s+(.+?)(?=\n|$)/gm);
    if (!bulletMatch || bulletMatch.length === 0) return undefined;
    return bulletMatch
      .slice(0, 3)
      .map(b => b.replace(/^[\s\-*]+/, '').trim())
      .join('; ');
  }

  /**
   * Extract key files to modify from Claude's response
   */
  private extractKeyFiles(content: string): string[] {
    const files: string[] = [];
    this.collectFilesFromKeyFilesSection(content, files);
    this.collectFilesFromBackticks(content, files);
    // Deduplicate and return
    return [...new Set(files)].slice(0, 10);
  }

  private collectFilesFromKeyFilesSection(content: string, files: string[]): void {
    const filesMatch = /###\s*(?:2\.\s*)?KEY FILES[^\n]*\n([\s\S]*?)(?=###|$)/i.exec(content);
    if (!filesMatch) return;
    const pathMatches = filesMatch[1].match(
      /[\w\-./]+(?:\.ts|\.js|\.html|\.json|\.service\.ts|\.component\.ts)/g,
    );
    if (pathMatches) files.push(...pathMatches);
  }

  private collectFilesFromBackticks(content: string, files: string[]): void {
    const backtickMatches = content.match(/`([^`]*(?:\.ts|\.js|\.html|\.json)[^`]*)`/g);
    if (!backtickMatches) return;
    for (const match of backtickMatches) {
      const file = match.replaceAll('`', '').trim();
      if (file.includes('/') || file.includes('.')) {
        files.push(file);
      }
    }
  }

  /**
   * Extract risk factors from Claude's response
   */
  private extractRiskFactors(content: string): string[] {
    const riskMatch = /###\s*(?:4\.\s*)?RISK FACTORS[^\n]*\n([\s\S]*?)(?=###|$)/i.exec(content);
    if (!riskMatch) return [];
    return collectBulletText(riskMatch[1]).slice(0, 5);
  }

  /**
   * Estimate complexity based on issue details
   */
  private estimateComplexity(
    issue: IssueTemplate,
    analysis: ContextAnalysisResult
  ): 'low' | 'medium' | 'high' {
    const priorityScores: Record<string, number> = { high: 2, medium: 1, low: 0 };
    const score =
      (priorityScores[issue.issue.priority] || 0) +
      this.rangeScore(issue.issue.requirements.length, 2, 5) +
      (issue.issue.constraints.length > 2 ? 1 : 0) +
      this.rangeScore(2 - analysis.similarContexts.length, 1, 2);

    if (score >= 5) return 'high';
    if (score >= 3) return 'medium';
    return 'low';
  }

  private rangeScore(value: number, lowThreshold: number, highThreshold: number): number {
    if (value > highThreshold) return 2;
    if (value > lowThreshold) return 1;
    return 0;
  }

  /**
   * Build implementation phases
   */
  private buildPhases(
    issue: IssueTemplate,
    _findings: ResearchFindings,
    analysis: ContextAnalysisResult
  ) {
    return [
      {
        name: 'Setup and Configuration',
        description: 'Set up development environment and review documentation',
        estimatedComplexity: 'low' as const,
        suggestedComponents: ['development environment', 'documentation'],
        dependencies: [],
      },
      {
        name: 'Core Implementation',
        description: `Implement ${issue.issue.title}`,
        estimatedComplexity: this.estimateComplexity(issue, analysis),
        suggestedComponents: issue.issue.technical_context.components,
        dependencies: ['Setup and Configuration'],
      },
      {
        name: 'Testing',
        description: 'Write and run unit, integration, and e2e tests',
        estimatedComplexity: 'medium' as const,
        suggestedComponents: ['test suite', 'test data'],
        dependencies: ['Core Implementation'],
      },
      {
        name: 'Documentation',
        description: 'Update documentation and configuration examples',
        estimatedComplexity: 'low' as const,
        suggestedComponents: ['docs', 'examples'],
        dependencies: ['Testing'],
      },
    ];
  }

  /**
   * Identify risk factors. Each rule is a `(condition, message)` pair so the
   * function reads as data, not nested ifs.
   */
  private identifyRiskFactors(
    issue: IssueTemplate,
    findings: ResearchFindings,
    analysis: ContextAnalysisResult,
    codeContextFindings?: CodeContextFindings,
  ): string[] {
    const rules: Array<{ condition: boolean; message: string }> = [
      {
        condition: findings.confidence < 0.5,
        message: 'Low confidence in documentation findings - may require additional research',
      },
      {
        condition: analysis.similarContexts.length === 0,
        message: 'No similar past implementations found - breaking new ground',
      },
      {
        condition: issue.issue.constraints.length > 2,
        message: `Multiple constraints to satisfy: ${issue.issue.constraints.join(', ')}`,
      },
      {
        condition: issue.issue.priority === 'high',
        message: 'High priority issue - requires careful attention and thorough testing',
      },
      {
        condition: issue.issue.technical_context.components.length > 3,
        message: 'Changes span multiple components - requires coordination and integration testing',
      },
    ];
    const risks = rules.filter(r => r.condition).map(r => r.message);

    // Provenance first. `parsePlanResponse` caps this list, and a warning says
    // whether the plan's own inputs can be trusted - losing that to the cap is
    // worse than losing any advisory risk below it. The advisory risk keeps its
    // original position, last, so a run on which nothing failed is unaffected.
    const codeContextRisks = this.getCodeContextRisks(codeContextFindings);
    return [...codeContextRisks.provenance, ...risks, ...codeContextRisks.advisory];
  }

  /**
   * Risk factors derived from the OpenDeepWiki code context findings, split by
   * whether they record an actual fault.
   *
   * `provenance` says the search itself failed, so it outranks the heuristic
   * risks. `advisory` does not: `confidence` is `insights.length > 0 ? 0.8 : 0.3`
   * upstream, so a low value restates "zero insights" and nothing more, and that
   * covers a search which worked and correctly found nothing as well as one that
   * failed. Only `warnings` separates those two, so only `warnings` is promoted.
   */
  private getCodeContextRisks(codeContextFindings?: CodeContextFindings): {
    provenance: string[];
    advisory: string[];
  } {
    if (!codeContextFindings) return { provenance: [], advisory: [] };
    const provenance: string[] = [];
    const advisory: string[] = [];
    if (codeContextFindings.warnings.length > 0) {
      provenance.push(`Code context warnings: ${codeContextFindings.warnings.join('; ')}`);
    }
    if (codeContextFindings.confidence < 0.5) {
      advisory.push('Low confidence in code architecture analysis - manual review recommended');
    }
    return { provenance, advisory };
  }

  /**
   * Estimate effort based on complexity and phases
   */
  private estimateEffort(complexity: 'low' | 'medium' | 'high', phaseCount: number): string {
    const baseHours: Record<string, number> = { low: 4, medium: 16, high: 40 };
    const hours = baseHours[complexity] * (phaseCount / 4);
    return this.formatDuration(hours);
  }

  private formatDuration(hours: number): string {
    const pluralize = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

    if (hours < 8) return pluralize(hours, 'hour');
    if (hours < 40) return pluralize(Math.round(hours / 8), 'day');
    return pluralize(Math.round(hours / 40), 'week');
  }

  /**
   * Main entry point to run the research workflow
   * @param issue The issue template to research
   * @param additionalContext Optional additional context (e.g., human feedback from previous iteration)
   */
  async research(issue: IssueTemplate, additionalContext?: string): Promise<ResearchState> {
    logResearchStart(issue, additionalContext);
    this.initResearchTodos();
    const initialState = buildInitialResearchState(issue, additionalContext);

    let result: typeof ResearchStateAnnotation.State;
    try {
      result = await observeStep({
        name: 'research',
        asType: 'agent',
        input: { title: issue.issue.title, domain: issue.issue.technical_context.domain, additionalContext },
        output: (r) => ({ phase: r.currentPhase, errors: r.errors }),
        failure: (r) => r.errors.join('; ') || undefined,
      }, () => this.graph.invoke(initialState));
    } catch (error) {
      return handleResearchError(error, initialState);
    }

    logResearchComplete(result);
    return result;
  }

  private initResearchTodos(): void {
    this.todos.clear();
    this.todos.addMany([
      { content: 'Search documentation', activeForm: 'Searching documentation' },
      { content: 'Search code context', activeForm: 'Searching code context' },
      { content: 'Analyze context', activeForm: 'Analyzing context' },
      { content: 'Generate orchestration plan', activeForm: 'Generating orchestration plan' },
    ]);
  }
}
