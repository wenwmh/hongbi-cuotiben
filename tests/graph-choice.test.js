"use strict";
const test=require('node:test'),assert=require('node:assert/strict');
const Q=require('../public/js/grading-quality.js'),E=require('../public/js/exam-core.js');
const question='在平面直角坐标系中，函数 $y=\\frac{k}{x}$（$k\\neq0$）的图象经过第二、四象限，则函数 $y=-kx+k^2$ 的图象大致为（ ）';
const evidence=()=>({type:'line',expected:{slope:'positive',y_intercept:'positive'},options:[
 {label:'A',slope:'negative',y_intercept:'positive',page:2,box:[80,300,330,500]},
 {label:'B',slope:'negative',y_intercept:'negative',page:2,box:[500,300,750,500]},
 {label:'C',slope:'positive',y_intercept:'positive',page:2,box:[80,550,330,800]},
 {label:'D',slope:'positive',y_intercept:'negative',page:2,box:[500,550,750,800]}]});
const result=(extra={})=>({no:'9',page:2,question,student_answer:'C',correct_answer:'D',verdict:'wrong',box:[.05,.1,.9,.5],error_box:[.2,.2,.4,.3],graph_check:evidence(),...extra});
test('识别此类直线图象选择题，不套用到普通填空或其他图形题',()=>{
 assert.equal(Q.isLineGraphChoice(result()),true);
 assert.equal(Q.isLineGraphChoice({question:'一次函数 y=2x+1 的图像大致为哪一项'}),true);
 assert.equal(Q.isLineGraphChoice({question:'求一次函数 y=2x+1 的零点'}),false);
 assert.equal(Q.isLineGraphChoice({question:'反比例函数 y=k/x 的图象大致为'}),false);
});
test('复现截图：推导指向 C 却给 D 时待核对，不能收入错题本',()=>{
 const r=Q.normalizeGradingQuestion(result());assert.equal(r.verdict,'review');assert.match(r.review_reason,/对应 C.*却是 D/);assert.equal(r.error_box,null);assert.equal(Q.isGradedWrong(r),false);
});
test('完整证据与 C 一致时允许正确判定，不自动把错误字母改为 C',()=>{
 const r=Q.normalizeGradingQuestion(result({correct_answer:'C',verdict:'correct'}));assert.equal(r.verdict,'correct');
 const x=Q.normalizeGradingQuestion(result());assert.equal(x.correct_answer,'D');assert.equal(x.verdict,'review');
});
test('缺 C/D、位置缺失或方向看不清时，不凭印象选择字母',()=>{
 const variants=[null,evidence(),evidence(),evidence()];variants[1].options=variants[1].options.slice(0,2);variants[2].options[2].slope='uncertain';variants[3].options[3].box=null;
 for(const graph_check of variants)assert.equal(Q.normalizeGradingQuestion(result({graph_check})).verdict,'review');
});
test('输出的题目范围补入下排 C/D，普通作业裁题不再止于 A/B',()=>{
 const r=Q.normalizeGradingQuestion(result({correct_answer:'C',verdict:'correct'}));assert.deepEqual(r.box,[.05,.1,.9,.8]);
});
test('识别题号阶段把四幅选项的区域并入主区域，试卷批改保留图形核对证据',()=>{
 const [q]=E.scanItems({questions:[{no:'9',question,box:[50,100,900,500],option_boxes:evidence().options.map(o=>({label:o.label,box:o.box}))}]},[{n:2}],2,()=> 'question9');
 assert.deepEqual(q.regions[0].box,[.05,.1,.9,.8]);
 const checked=E.applyResult(q,result());assert.equal(checked.verdict,'review');assert.equal(checked.graph_check.options.length,4);
 const correct=E.applyResult(q,result({correct_answer:'C',verdict:'correct'}));assert.equal(correct.verdict,'correct');
});
test('图形核对记录可查看并转义，学生选择和判定矛盾时不通过',()=>{
 assert.equal(Q.normalizeGradingQuestion(result({correct_answer:'C',verdict:'wrong'})).verdict,'review');
 const x=result();x.graph_check.options[0].label='<script>';const html=Q.graphChoiceHtml(x);assert.ok(!html.includes('<script>'));assert.ok(html.includes('&lt;script&gt;'));
});
