import { describe, expect, it } from 'vitest';
import { bbox, examTemplate, gradeResult, provider, question, toolInputs } from './index.js';
describe('shared schema',()=>{
  it('rejects invalid normalized boxes and tool arguments',()=>{
    expect(bbox.safeParse([0,0,1001,20]).success).toBe(false);
    expect(toolInputs.view_page.safeParse({page:1,path:'not-an-asset-id'}).success).toBe(false);
    expect(toolInputs.crop_and_zoom.safeParse({page:1,bbox:[0,0,1000,1000],scale:2}).success).toBe(true);
  });
  it('allows millipoint scores and rejects excess precision on standards and grades',()=>{
    const row={id:'q',no:'1',kind:'short_math',stem:'S',maxScore:.001,rubric:[{id:'r',max:.001,description:'D'}]};
    expect(question.safeParse(row).success).toBe(true);
    expect(question.safeParse({...row,maxScore:.0004,rubric:[{...row.rubric[0],max:.0004}]}).success).toBe(false);
    expect(gradeResult.shape.earned_score.safeParse(.0004).success).toBe(false);
    expect(gradeResult.shape.earned_score.safeParse(.1+.2).success).toBe(true);
  });
  it('rejects rubric sums and strips stored credentials from output',()=>{
    const t={id:'t',ownerId:'u',version:1,title:'S',questions:[{id:'q',no:'1',kind:'choice',stem:'S',maxScore:2,rubric:[{id:'p',max:1,description:'D'}]}]};
    expect(examTemplate.safeParse(t).success).toBe(false);
    t.questions[0].maxScore=1;expect(examTemplate.safeParse(t).success).toBe(true);
    expect(provider.parse({id:'p',ownerId:'u',hasApiKey:true,name:'p',model:'m',baseUrl:'https://a.example',encryptedKey:'not-public'})).not.toHaveProperty('encryptedKey');
  });
});
