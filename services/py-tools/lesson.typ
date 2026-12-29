#let d = json("data.json")
#let ink = rgb("#222c36")
#let red = rgb("#a33328")
#let muted = rgb("#586573")
#let rule = rgb("#d2d8dd")
#let available = sys.inputs.available.split("|")
#let symbols = ("STIX Two Math", "STIX Math", "New Computer Modern Math", "DejaVu Sans").filter(f => f in available)
#set text(font: (sys.inputs.family, "Libertinus Serif") + symbols, lang: "zh", size: 11pt, fill: ink)
#show math.equation: set text(font: symbols)
#set par(leading: 0.72em)
#set page(
  paper: "a4", margin: (x: 19mm, top: 25mm, bottom: 23mm),
  header: [
    #set text(size: 9pt, fill: muted)
    #text(fill: red, weight: "bold", d.brand) #h(1fr) #d.student #h(5mm) 第 #d.questionNo 题
    #v(1mm)
    #line(length: 100%, stroke: 0.7pt + red)
  ],
  footer: [
    #line(length: 100%, stroke: 0.5pt + rule)
    #v(1mm)
    #set text(size: 9pt, fill: muted)
    #d.batch #h(1fr) 讲评与复练 #h(5mm) #context counter(page).display("01") / 04
  ],
)
#let title(body) = block(below: 7mm)[#text(size: 22pt, weight: "bold", body)]
#let label(body) = block(above: 6mm, below: 3mm)[#text(size: 11pt, fill: red, weight: "bold", body)]
#let lines(n) = for i in range(n) {
  block(width: 100%, height: 10mm, spacing: 0pt, stroke: (bottom: 0.4pt + rule))
}
#let writing() = block(width: 100%, height: 1fr, breakable: false, layout(area => {
  lines(calc.floor(area.height / 10mm))
}))
#let fit(h, body) = block(width: 100%, breakable: false, {
  layout(area => {
    for pt in (12pt, 11pt, 10pt, 9pt, 8pt) {
      let item = text(size: pt, body)
      if measure(item, width: area.width).height <= h {
        return item
      }
    }
    // Clip only between complete lines. Paragraphs use the same baseline grid.
    set text(size: 8pt, top-edge: 7pt, bottom-edge: -1pt)
    set par(leading: 4pt, spacing: 4pt)
    let rows = calc.floor((h - 6mm) / 12pt)
    block(height: rows * 12pt - 2pt, width: 100%, clip: true, spacing: 0pt, body)
    block(height: 6mm, spacing: 0pt, width: 100%, align(right + horizon, text(fill: muted)[… 详见原卷与完整讲评]))
  })
})
#let panel(body) = block(width: 100%, fill: rgb("#f5f6f7"), inset: 4mm, radius: 1mm, body)
#title[学情诊断]
#fit(34mm, d.stem)
#label[原卷作答]
#if d.evidence {
  align(center, image("evidence.jpg", width: 100%, height: 78mm, fit: "contain"))
} else {
  fit(40mm, d.work)
  lines(3)
}
#label[判分与订正提示]
#panel(fit(46mm, [
  #text(weight: "bold", d.diagnosis)
  #if d.parts.len() > 0 {
    parbreak()
    d.parts.join([　／　])
  }
]))
#label[我的订正]
#writing()
#pagebreak()
#title[分步推导]
#label[从题设出发]
#fit(47mm, d.stem)
#label[解题过程]
#fit(120mm, [
  #for (i, step) in d.steps.enumerate() {
    parbreak()
    text(fill: red, weight: "bold", str(i + 1) + ".  ")
    step
  }
])
#label[补充推导]
#writing()
#pagebreak()
#title[图解与核对]
#if d.figures > 0 {
  grid(
    columns: if d.figures == 1 { (1fr,) } else { (1fr, 1fr) },
    gutter: 4mm,
    ..range(d.figures).map(i => image(
      "figure-" + str(i) + ".svg", width: 100%,
      height: (90mm / calc.ceil(d.figures / 2)), fit: "contain",
    ))
  )
} else {
  label[画图或列式]
  block(width: 100%, height: 75mm, stroke: 0.5pt + rule)
}
#label[对照标准解答]
#panel(fit(52mm, d.answer))
#label[回看作答，写下需要修改的一步]
#fit(24mm, d.work)
#writing()
#pagebreak()
#title[同类巩固]
#fit(62mm, d.practice)
#label[独立作答]
#writing()
#line(length: 100%, stroke: (paint: muted, thickness: 0.6pt, dash: "dashed"))
#align(center, text(size: 9pt, fill: muted)[沿虚线折叠，完成后展开核对])
#v(2mm)
#rotate(180deg)[#panel(fit(33mm, [#text(fill: red, weight: "bold")[参考答案] #h(3mm) #d.practiceAnswer]))]
