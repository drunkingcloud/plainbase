# Laughable Loves 真实语料检索测试（2026-12-29）

语料: epub 提取 7 个故事文件, 501 切片。搭配: Qwen/Qwen3-Embedding-0.6B + FTS5 bigram + RRF + Qwen/Qwen3-Reranker-0.6B + Qwen/Qwen3-32B。

## 细节-英文
问题: What does Mr. Zaturecky want from the narrator, and why does the narrator keep avoiding him?

重排 Top6 定位:
- 05-Chapter01.md | 2 | L40-L42 | score 0.9992
- 05-Chapter01.md | 12 | L488-L494 | score 0.9991
- 05-Chapter01.md | 4 | L66-L68 | score 0.9971
- 05-Chapter01.md | 6 | L180-L192 | score 0.9971
- 05-Chapter01.md | 4 | L72-L74 | score 0.997
- 05-Chapter01.md | 2 | L36-L38 | score 0.9935

回答:

Mr. Zaturecky wants the narrator to write a review of his scholarly work for the journal *Visual Arts* [2]. The narrator avoids him because they believe their own opinions on nineteenth-century art are "devious and eccentric," and thus their criticism might harm Zaturecky’s chances of publication [1]. Additionally, the narrator privately considers Zaturecky’s paper "the most awful crap"—lacking scholarly value and originality—and resents the pressure to act as a critic, especially since their own essay was rejected by the same journal [2][4]. The narrator also employs avoidance tactics (e.g., hiding their schedule, traveling to Germany) to evade direct confrontation, as they dislike delivering unpleasant judgments and wish to protect their professional authority [3][6].

引用编号: [1, 2, 3, 4, 6]

## 细节-中文跨语言
问题: 第一篇故事里，扎图雷茨基先生想让叙述者帮他做什么？叙述者为什么一直躲着他？

重排 Top6 定位:
- 05-Chapter01.md | 6 | L194-L194 | score 0.9989
- 05-Chapter01.md | 12 | L488-L494 | score 0.9983
- 05-Chapter01.md | 2 | L40-L42 | score 0.9982
- 05-Chapter01.md | 6 | L180-L192 | score 0.9942
- 05-Chapter01.md | 3 | L46-L48 | score 0.9932
- 05-Chapter01.md | 12 | L470-L476 | score 0.9919

回答:

在故事中，扎图雷茨基先生请求叙述者帮他撰写一篇关于其学术论文的评论[5]。叙述者最初躲着他，是因为他认为扎图雷茨基的论文“没有学术价值”且“不原创”，并担心直接批评会引发冲突或伤害对方[2]。此外，叙述者曾误以为扎图雷茨基对秘书（或Klara）有不当意图，导致他一度对扎图雷茨基充满愤怒并刻意回避[4]。最终，叙述者通过信件委婉拒绝了这一请求，借口自己的观点可能对扎图雷茨基不利[3]。

引用编号: [2, 3, 4, 5]

## 细节-搭车游戏
问题: In the hitchhiking game story, what game do the young man and the girl start playing at the gas station, and how does it change their relationship?

重排 Top6 定位:
- 09-Chapter28.md | 10 | L230-L238 | score 0.998
- 09-Chapter28.md | 9 | L186-L186 | score 0.9933
- 09-Chapter28.md | 3 | L50-L54 | score 0.8771
- 09-Chapter28.md | 1 | L10-L10 | score 0.876
- 09-Chapter28.md | 4 | L62-L64 | score 0.8616
- 09-Chapter28.md | 1 | L12-L12 | score 0.8108

回答:

在加油站的搭便车游戏中，年轻男子和女孩开始扮演司机与搭便车者的角色，通过伪装的互动来测试彼此的情感边界。年轻男子假装成陌生司机，试图以“征服”搭便车者（即他的女友）为游戏目标，甚至表现出想羞辱她的倾向，例如要求她脱衣并质疑她的价值[1]。而女孩则以“诱骗”和“拒绝”作为回应，既扮演搭便车者，又通过矛盾的言行（如假装生气、重新诠释自己的行为）让游戏更具戏剧性[5]。  

这一游戏逐渐模糊了现实与虚构的界限，导致两人关系出现张力：年轻男子将游戏视为对女友不忠的“亲密观察”，既痛苦又矛盾地享受这种控制感[2]；而女孩则在游戏的挑逗与现实的嫉妒之间摇摆，最终通过自我调整将冲突转化为对假期的浪漫化想象[5]。尽管游戏中有短暂的敌意和误解（如女孩因男子的轻浮话语感到被冒犯[3]），但两人最终仍依赖彼此的亲密纽带（如男子轻抚她额头的动作[4]），使游戏成为关系中试探与调情的媒介。

引用编号: [1, 2, 3, 4, 5]

## 细节-哈维尔医生
问题: Why does Dr. Havel go to the spa, and what does he try to prove to himself there?

重排 Top6 定位:
- 15-Chapter90.md | 11 | L311-L311 | score 0.9988
- 15-Chapter90.md | 1 | L18-L18 | score 0.9983
- 15-Chapter90.md | 1 | L10-L12 | score 0.9981
- 15-Chapter90.md | 10 | L291-L291 | score 0.9981
- 15-Chapter90.md | 7 | L195-L201 | score 0.997
- 15-Chapter90.md | 3 | L58-L58 | score 0.997

回答:

Dr. Havel goes to the spa for medical treatment due to gall bladder attacks, as indicated by his need to undergo a "cure" and partake in mineral water sessions three times daily [2]. At the spa, he attempts to prove to himself that he can still recognize and engage with "genuine erotic beauty" in women, distinct from superficial prettiness, as he reflects on his aging and the contrast between his current physical state and his past vitality [5]. This introspection is tied to his awareness of his own mortality and the emotional weight of his wife’s jealousy during his absence [3].

引用编号: [2, 3, 5]

## 细节-爱德华
问题: Why does Eduard pretend to believe in God, and what trouble does his pretence cause at school?

重排 Top6 定位:
- 17-Chapter102.md | 5 | L174-L178 | score 0.9998
- 17-Chapter102.md | 5 | L180-L180 | score 0.9998
- 17-Chapter102.md | 6 | L220-L224 | score 0.9998
- 17-Chapter102.md | 2 | L34-L36 | score 0.9997
- 17-Chapter102.md | 10 | L482-L488 | score 0.9997
- 17-Chapter102.md | 5 | L136-L136 | score 0.9996

回答:

Eduard pretends to believe in God to avoid appearing hypocritical and to navigate social expectations, particularly in his interactions with Alice. He acknowledges the contradiction between his rational understanding (which suggests faith in God is outdated and leads to obscurantism [2]) and his personal, emotional conviction that God exists "deep down" in his heart [2]. This pretense causes trouble at school when confronted by colleagues, such as the teacher with glasses, who point out his inconsistent behavior—crossing himself in public while dismissing faith as medieval [1]. The school authorities, including the directress, reject his attempts to reconcile belief in God with communist ideals, labeling the two as "irreconcilable" [3]. His dishonesty creates tension, as his statements are seen as evasive or contradictory, undermining his credibility and clashing with the institution's ideological stance.

引用编号: [1, 2, 3]

## 跨篇综合
问题: Across these stories, how do characters use lies or role-playing in their love affairs? Give examples from at least two stories.

重排 Top6 定位:
- 07-Chapter14.md | The Betrayal | L362-L362 | score 0.2574
- 07-Chapter14.md | The Betrayal | L364-L368 | score 0.0632
- 05-Chapter01.md | 11 | L456-L458 | score 0.0494
- 09-Chapter28.md | 6 | L122-L122 | score 0.0197
- 09-Chapter28.md | 4 | L72-L74 | score 0.0181
- 17-Chapter102.md | 10 | L446-L446 | score 0.0091

回答:

在这些故事中，角色通过谎言或角色扮演来处理他们的爱情关系，体现了对真实情感的逃避或对表面行为的操控。  

1. **马丁的“游戏化”爱情**（[1]）：  
   马丁将婚外情转化为一种无害的“游戏”，以此逃避对婚姻的责任。尽管他深爱妻子并维持着“最常规的婚姻”[1]，但他沉迷于将激情投入虚幻的冒险中，这种行为被描述为“不安分、轻浮且易犯错的青春”，并未真正触及现实。叙述者也参与其中，明知这是虚幻却仍配合演出，甚至自嘲比马丁更可笑[2]。  

2. **女孩的“诱惑者”角色扮演**（[4]）：  
   在另一段关系中，女孩主动扮演“艺术化的诱惑者”角色，模仿廉价文学中“搭便车的少女”形象，以吸引她的情人。她通过假装成“不负责任、不检点的另一个女人”来克服自身的嫉妒，并赋予自己轻浮与放纵的特质[4]。这种角色扮演不仅是对真实自我的掩饰，也成为她掌控关系的工具。  

3. **埃德华与爱丽丝的虚幻互动**（[6]）：  
   埃德华意识到他与爱丽丝的爱情冒险是“可笑的、由偶然和错误构成的”，缺乏严肃性与意义。他将两人的互动比作“没有支撑的货币”或“纸做的砝码”，暗示他们的行为如同模仿他人姿态的表演，最终沦为“影子般的角色”[6]。这种虚伪的模仿暴露了关系的空洞。  

这些例子表明，角色通过虚构或角色扮演来满足情感需求，但同时也陷入自我欺骗与疏离的困境。

引用编号: [1, 2, 4, 6]

## 无答案拒答
问题: What is the narrator's bank account number and home address in Prague?

重排 Top6 定位:
- 05-Chapter01.md | 7 | L198-L198 | score 0.7468
- 05-Chapter01.md | 4 | L88-L96 | score 0.5342
- 05-Chapter01.md | 5 | L100-L100 | score 0.4197
- 05-Chapter01.md | 1 | L20-L22 | score 0.2444
- 05-Chapter01.md | 12 | L470-L476 | score 0.0584
- 05-Chapter01.md | 11 | L410-L412 | score 0.0272

回答:

当前选中的资料中未找到相关内容。

引用编号: []
