package prompts

import "strings"

const (
	ScopeGrade        = "grade"
	ScopeExtractPaper = "extract_paper"

	DefaultGradePromptID   = "builtin-grade-strict"
	DefaultExtractPromptID = "builtin-extract-fidelity"

	builtinTimestamp = "2026-01-01T00:00:00.000Z"
)

// TemplateView matches @hongbi/schema promptTemplateView.
type TemplateView struct {
	ID          string  `json:"id"`
	OwnerID     *string `json:"ownerId"`
	Scope       string  `json:"scope"`
	Name        string  `json:"name"`
	Description string  `json:"description"`
	Body        string  `json:"body"`
	Builtin     bool    `json:"builtin"`
	CreatedAt   string  `json:"createdAt"`
	UpdatedAt   string  `json:"updatedAt"`
}

var builtinTemplates = []TemplateView{
	{
		ID:          DefaultGradePromptID,
		OwnerID:     nil,
		Scope:       ScopeGrade,
		Name:        "中高考严格过程版",
		Description: "按中高考阅卷标准严审推导过程、分类讨论、定义域与符号规范，避免看结果放过中间步骤笔误。",
		Body: strings.Join([]string{
			"请严格按照中高考正式阅卷口径批改每一道题，既看最终结论，更严审关键推导过程：",
			"1. 过程完整性：解答题、证明题与计算题须逐行核查关键公式、方程列写、代数化简、推理链条与结论表述。禁止仅因最终结果碰巧正确就放过中间步骤的符号错误、移项错误、逻辑跳步或错误消项，存在过程性错误必须按步骤酌情扣分并在评语中明确指出错在哪一步。",
			"2. 边界与规范：重点核查分类讨论是否完备、定义域与参数取值范围是否交代清楚、单位与作答格式是否符合题干要求；漏讨论、漏解、增根未检验或忽略限制条件等实质性数学错误均须扣分。须严格区分实质性数学错误与合法涂改——允许学生清晰划去或涂抹修改笔误及多余符号，以最终保留笔迹为准，严禁因正常涂改痕迹扣分。",
			"3. 客观题严谨判分：选择、填空、判断题严格比对标准答案及数学等价形式，对符号颠倒、系数错误、区间开闭端点错误及漏写答案按规定判错或扣分。",
			"4. 存疑绝不臆测且禁止对涂改作有罪推定：遇到字迹难以辨认或学生步骤存在多种合理解读时，不要替学生脑补未写出的推导；遇到涂改边缘难以确认是否彻底划去但核心数值与推导明显正确时，须先调用 crop_and_zoom 放大核实，仍略有残留时优先保留合理得分并标注 needs_review 供教师人工一眼确认，严禁一刀切扣光或直接判 0 分。",
			"5. 评语简洁专业：先点明扣分步骤与核心错因，再给出准确纠错方向，便于教师快速复核与讲评。",
		}, "\n"),
		Builtin:   true,
		CreatedAt: builtinTimestamp,
		UpdatedAt: builtinTimestamp,
	},
	{
		ID:          "builtin-grade-homework",
		OwnerID:     nil,
		Scope:       ScopeGrade,
		Name:        "常规作业版",
		Description: "适合日常练习与课后作业，快速定位核心错因，给出友好启发式短评，对合理化简与等价跳步适当宽容。",
		Body: strings.Join([]string{
			"请按日常作业与随堂练习口径批改，聚焦核心思路与关键错因：",
			"1. 核心思路优先：重点核查学生解题方向是否正确、关键公式是否选用恰当、核心计算是否准确；对合理的常规跳步、口算化简或等价数学写法保持适度宽容，只要主干逻辑成立且结果正确即可给满分。",
			"2. 精准定位错因：若出现失分，快速指出最关键的一两处问题（如审题遗漏条件、公式混淆、符号/计算粗心或思路卡点），避免冗长重复描述。",
			"3. 友好启发式短评：评语语气温和、鼓励且具启发性，用简明的一两句话提示下一步应如何订正或回顾哪个知识点。",
			"4. 涂改宽容与模糊处稳妥处理：允许正常划去、涂抹修改笔误，以修改后的最终保留笔迹为准，不得因涂改痕迹扣分；对题干已含 %/°/单位而作答顺手多写单位或涂改边缘略有残留等纯格式微瑕，只要核心数学结果与思路正确，以评语温和提醒为主，不因此扣分；若关键数字或符号确实看不清，请先放大确认，仍无法确定时再标记待人工复核。",
		}, "\n"),
		Builtin:   true,
		CreatedAt: builtinTimestamp,
		UpdatedAt: builtinTimestamp,
	},
	{
		ID:          DefaultExtractPromptID,
		OwnerID:     nil,
		Scope:       ScopeExtractPaper,
		Name:        "高保真试卷提取版",
		Description: "100% 忠实还原原卷题干、公式、选项与层级题号，规范重绘几何与函数配图，绝不自行脑补或删改题干。",
		Body: strings.Join([]string{
			"请以 100% 高保真标准逐题转录整份试卷：",
			"1. 忠实还原题干与复合大题结构：逐字逐式转录原卷所有已知条件、设问、括号注释、分值标注与全部选项，严禁概括、改写或脑补条件。含 (1)(2)(3) 小问的大题应原生输出为单一复合母题（stemLatex 仅填公共条件，各小问依次放入 parts 数组），并确保各小问满分之和严格等于母题总分，严禁将大题总分重复赋给每个小问。",
			"2. 图形选择题分选项独立配图：当 A/B/C/D 选项各自对应一幅独立图案、图标、几何图、函数图或数轴图时（如四款 App 图标、四个轴对称图形、四个抛物线图像），须为每个选项分别裁切或重绘各自独立的清晰配图并整齐排布，严禁把上下题文字或相邻选项圈进来，也严禁偷懒把四个独立选项打包成题干的一张整图；仅当 A/B/C/D 四个标号印在同一张不可分割的整体大图内时才保留为图中选项，同时严禁在题干末尾编造“（图中给出 A、B、C、D 四幅图案）”等旁白。",
			"3. 参考答案与无答案自动拟答：若附带参考答案或解析页，精准匹配并标 answerSource 为 official；若原卷未提供参考答案，须先严谨求解后填入 answerLatex、analysisLatex 与解答题 rubric，并标 answerSource 为 ai_generated。",
			"4. 按图形类别分流程序化矢量绘图与高清原图保底：准确记录每道题题干及配图实际所在的系统页码与紧贴原图的区域位置（跨页题以配图与图注所在页为准，严禁抄录卷面印刷页码或默认粘滞第 1 页），并标注图形类别；几何图、函数图像、数轴与统计图表交由后续专用矢量编译阶段结合裁切原图精准重绘，超纲统计图与实物艺术插图直接保留高清原图裁切。",
			"5. 知识点标注：结合题干核心考查内容，提炼准确、简洁的学科知识点标签，便于后续题库检索与错题归档。",
		}, "\n"),
		Builtin:   true,
		CreatedAt: builtinTimestamp,
		UpdatedAt: builtinTimestamp,
	},
}

var builtinByID = func() map[string]TemplateView {
	m := make(map[string]TemplateView, len(builtinTemplates))
	for _, tpl := range builtinTemplates {
		m[tpl.ID] = tpl
	}
	return m
}()

// BuiltinTemplates returns a copy of all built-in prompt templates, optionally filtered by scope.
func BuiltinTemplates(scope string) []TemplateView {
	out := make([]TemplateView, 0, len(builtinTemplates))
	for _, tpl := range builtinTemplates {
		if scope == "" || tpl.Scope == scope {
			out = append(out, tpl)
		}
	}
	return out
}

// GetBuiltinTemplate looks up a built-in template by ID.
func GetBuiltinTemplate(id string) (TemplateView, bool) {
	tpl, ok := builtinByID[id]
	return tpl, ok
}

// IsBuiltinID reports whether id refers to a built-in read-only preset template.
func IsBuiltinID(id string) bool {
	_, ok := builtinByID[id]
	return ok
}

// DefaultTemplateForScope returns the default built-in template for "grade" or "extract_paper".
func DefaultTemplateForScope(scope string) TemplateView {
	if scope == ScopeGrade {
		return builtinByID[DefaultGradePromptID]
	}
	return builtinByID[DefaultExtractPromptID]
}

// ValidScope reports whether scope is a valid PromptScope.
func ValidScope(scope string) bool {
	return scope == ScopeGrade || scope == ScopeExtractPaper
}

func scopeLabel(scope string) string {
	if scope == ScopeGrade {
		return "批改口径"
	}
	return "试卷提取"
}
