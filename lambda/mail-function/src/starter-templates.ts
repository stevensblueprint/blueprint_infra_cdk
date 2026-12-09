/**
 * Team templates Blueprint Mail adds once per deployment, the first time anyone lists templates (see
 * `MailService.listTemplates`). Members can edit or delete them like any template; a deleted one is
 * not added again. Changing this list later affects only deployments that have not added theirs yet.
 *
 * Each body is plain text, one entry per paragraph, and stops before the closing: the sender's
 * signature follows it. Square brackets mark what the sender fills in before sending. A template
 * without `subject` keeps the reply's "Re: ..." subject; a template's subject is used only for a new
 * email. Templates are shared across mailboxes, so the mailbox each one is written for is noted in a
 * comment only.
 */
export interface StarterTemplate {
  name: string;
  subject?: string;
  paragraphs: string[];
}

export const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  // Written for npo@
  {
    name: "NPO cold introduction",
    subject: "Exploring a Technology Partnership with Blueprint",
    paragraphs: [
      "Hi [their name],",
      "My name is [your name], and I’m the [your role] of Stevens Blueprint, a student-led organization at Stevens Institute of Technology. We design and build custom tools for nonprofits, such as websites, internal platforms, data systems, and automation, free of charge. You can view a selection of our past projects at https://sitblueprint.com/projects/.",
      "We recently came across [organization] and were inspired by [one specific thing about their work]. We think [a tool idea for them, such as a volunteer sign-up site] could help with [a task that takes up their staff’s time], and we would love to explore it with you.",
      "As a first step, we usually schedule a short video call to learn about your mission and current challenges. The call is purely exploratory. If you’re interested, you can choose a time using this link: [link]",
      "Thank you for your time, and we look forward to learning more about your work.",
    ],
  },
  {
    name: "Referred NPO follow-up",
    subject: "Great to Connect! Following Up on a Potential Blueprint Partnership",
    paragraphs: [
      "Hi [their name],",
      "It was great talking with you about [one thing they told you about their work]. My name is [your name], and I’m the [your role] of Stevens Blueprint. I’m following up on our conversation to see how we might support [organization].",
      "As a reminder, Blueprint is a student-led organization at Stevens Institute of Technology that builds custom software for nonprofits, free of charge. You can view a selection of our past work at https://sitblueprint.com/projects/.",
      "As a next step, we’d love to schedule an introductory video call to understand your goals and where a technology solution could help most. You can choose a time that works best for you using this link: [link]",
      "Thank you again for taking the time to connect. We look forward to continuing the conversation.",
    ],
  },
  {
    name: "NPO follow-up, no reply",
    paragraphs: [
      "Hi [their name],",
      "I’m following up on my email below about Stevens Blueprint, a student organization that builds free software for nonprofits. I would be grateful for the chance to talk about how [the tool idea from your first email] could support [organization]. If you’re open to a short call, you can choose a time here: [link]",
      "Thank you for your time.",
    ],
  },
  {
    name: "Send project proposal",
    paragraphs: [
      "Hi [their name],",
      "Thank you for meeting with us. Please fill in the attached project proposal. It asks about your organization, your mission and goals, and the features you’d like.",
      "You don’t need technical details yet, because our team can suggest solutions. For now, Blueprint can only take on projects for 501(c)(3) nonprofits.",
      "Once we have your proposal, we’ll review it and let you know whether we can take on the project. If you have questions while filling it out, reply here and we’ll help.",
    ],
  },
  {
    name: "NPO partnership accepted",
    subject: "Blueprint Partnership with [organization]",
    paragraphs: [
      "Dear [their name],",
      "We’ve reviewed your proposal, and we’d like [organization] to partner with Blueprint for the [academic year] academic year.",
      "If you’re still interested in working with us, please reply to let us know. We’ll then set up a meeting in [month] to discuss your project.",
      "Thank you again for your interest in Blueprint.",
    ],
  },
  {
    name: "NPO proposal declined",
    subject: "Blueprint Proposal Update",
    paragraphs: [
      "Dear [their name],",
      "Thank you for submitting a project proposal to Blueprint. After reviewing all proposals, we’ve chosen other projects for the [academic year] academic year, so we can’t take on yours this time.",
      "We appreciate the time you spent working with us. We’ll keep [organization] on our list for future projects.",
    ],
  },
  // Written for sponsor@
  {
    name: "Sponsorship outreach",
    subject: "[company] x Stevens Blueprint",
    paragraphs: [
      "Hi [their name],",
      "My name is [your name], and I’m the [your role] of Stevens Blueprint, a student organization at Stevens Institute of Technology. Our teams of developers, UI/UX designers, and product managers spend the year building free software for nonprofits.",
      "I’m reaching out because [one specific reason this company fits, such as a tool our students use or a program you run]. Sponsorship from [company] would help us maintain our internal infrastructure, host learning workshops, and recruit qualified students. Support could take the form of money, merchandise, or networking opportunities.",
      "In return, we can connect you with students who have real software development experience. We would also be happy to promote [company] at our workshops and events, on LinkedIn and Instagram, and in our newsletter.",
      "I’ve attached our partnership proposal with more detail. Would you be open to a short call to discuss it?",
      "Thank you for your time and consideration.",
    ],
  },
  {
    name: "Invite partner to host an event",
    subject: "Stevens Blueprint x [company]: Another Event Together",
    paragraphs: [
      "Hi [their name],",
      "We had a wonderful experience hosting [event] with your team. The session was valuable for our students, especially [one thing students valued], and we appreciated the time and guidance your team provided.",
      "We would love to collaborate again. Would your team be interested in hosting a professional development workshop for our members in [month]? Many of our students are passionate about STEM and would benefit from learning from industry professionals like yourselves. We are flexible around your team’s availability and would be happy to set up a call to plan it.",
      "Thank you for your time and consideration. I look forward to hearing from you.",
    ],
  },
  {
    name: "Sponsor inquiry reply",
    paragraphs: [
      "Hi [their name],",
      "Thank you for your interest in supporting Stevens Blueprint. We’re a student club at Stevens Institute of Technology that builds free software for nonprofits.",
      "Sponsorship pays for our workshops, internal infrastructure and recruiting. In return, we promote sponsors at our events and on our social accounts, and introduce them to students who build software for nonprofit partners.",
      "Our partnership proposal is attached. It lists what we’d like to do with companies: technical resources and mentorship, events at Stevens, and our end-of-year project showcase.",
      "Would you be open to a short call? [day and time] works for us, or send a few times that suit you.",
    ],
  },
  // Written for hello@
  {
    name: "Nonprofit inquiry reply",
    paragraphs: [
      "Hi [their name],",
      "Thank you for reaching out to Stevens Blueprint and for telling us about [organization]. We’re a student-led organization at Stevens Institute of Technology that builds custom software for nonprofits, free of charge. You can view a selection of our past projects at https://sitblueprint.com/projects/.",
      "As a first step, we usually schedule a short video call to learn about your mission, who would use the tool you have in mind, and the problem it would solve. You can choose a time using this link: [link]",
      "At this time, Blueprint can only support 501(c)(3) nonprofits. After the call, we’ll send you a short project proposal to fill in.",
      "Our projects usually run over the academic year. We scope the project over the summer and early fall, then build it through the end of the spring semester.",
      "We look forward to learning more about your work.",
    ],
  },
  {
    name: "Joining outside the application cycle",
    paragraphs: [
      "Hi [their name],",
      "Thank you for your interest in joining Stevens Blueprint! Our project teams recruit through an application cycle, and the next one opens in [month]. We’ll announce it on our Discord and Instagram, and you’re welcome to apply then.",
      "In the meantime, you can still get involved. Our weekly Tech Team workshops on [day and time] are open to everyone, and you’re always welcome at our events and general body meetings.",
      "You can join our Discord at [link] to hear about workshops, events and the next application cycle, and to ask us any questions there.",
      "We hope to see you soon!",
    ],
  },
  {
    name: "Event invitation reply",
    paragraphs: [
      "Hi [their name],",
      "Thank you for inviting Stevens Blueprint to [event]. We’d be glad to take part. [name and role of who will attend] will represent Blueprint.",
      "If you need a short description of the club, you’re welcome to use this: Stevens Blueprint is a student-led organization at Stevens Institute of Technology that builds free software for nonprofits.",
      "If there’s anything else you need from us before the event, please reply to this email.",
      "Thank you again, and we look forward to it!",
    ],
  },
  {
    name: "Sharing an outside opportunity",
    paragraphs: [
      "Hi [their name],",
      "Thank you for thinking of Stevens Blueprint’s members. We’re happy to share [opportunity] with our members on [where you’ll share it, such as Discord or the newsletter].",
      "If there’s a flyer, a short description or a deadline you’d like students to see, please send it and we’ll include it.",
      "Thank you again for reaching out.",
    ],
  },
];
