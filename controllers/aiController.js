const { GoogleGenerativeAI } = require("@google/generative-ai");
const mongoose = require('mongoose');

// Import các Mongoose model của bạn
const Bundle = require('../Db/models/BundleSchema');
const Category = require('../Db/models/CategorySchema');
const GroupQuestion = require('../Db/models/GroupQuestionSchema');
const TeacherQuiz = require('../Db/models/TeacherQuizSchema');

// Khởi tạo Gemini AI
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
// helpers
function transformMatchingPairsToMappingStr(pairs, itemsA, itemsB) {
  // pairs: [["big","to lớn"],["small","nhỏ"]]
  // mapping thành: 1-b,2-a,... theo chỉ số (A:1..n, B:a..z)
  const indexA = (val) => itemsA.findIndex(v => v === val) + 1;
  const indexB = (val) => {
    const idx = itemsB.findIndex(v => v === val);
    // 0->a, 1->b ... 25->z
    return String.fromCharCode('a'.charCodeAt(0) + idx);
  };
  return (pairs || []).map(([a, b]) => `${indexA(a)}-${indexB(b)}`).join(',');
}

async function persistBundleFromPreview(preview, { session }) {
  const { bundleName, classId, teacherId, instituteCode, categories } = preview;

  // Tạo trước Bundle để nhúng bundleId trực tiếp vào Category (tránh "dummy")
  const savedBundle = await Bundle.create([{
    bundleName, classId, teacherId, categoryIds: []
  }], { session }).then(r => r[0]);

  const categoryIds = [];

  for (const cat of categories) {
    const groupIds = [];

    for (const group of (cat.groupQuestions || [])) {
      // Lưu GroupQuestion
      const savedGroup = await GroupQuestion.create([{
        groupName: group.groupName,
        type: group.type,
        comprehension: group.comprehension || "",
        teacherId
      }], { session }).then(r => r[0]);

      // Lưu quizzes
      const quizzes = group.quizzes || [];
      for (const q of quizzes) {
        let payload = {
          question: q.question || "",
          explanation: q.explanation || "",
          type: q.type,
          groupId: savedGroup._id,
          createdBy: teacherId,
          instituteCode,
          groupName: group.groupName
        };

        if (q.type === 3) {
          // Nối từ
          const mapping = transformMatchingPairsToMappingStr(q.correctanswer, q.matchingItemsA, q.matchingItemsB);
          payload.matchingItemsA = q.matchingItemsA || [];
          payload.matchingItemsB = q.matchingItemsB || [];
          payload.options = []; // luôn rỗng cho nối từ
          payload.correctanswer = mapping;
        } else {
          // Trắc nghiệm / Tự luận / Flashcard / Đọc hiểu các loại (nếu dùng)
          payload.options = q.options || [];
          payload.correctanswer = q.correctanswer; // chuỗi, số index hoặc mảng tùy quy ước hiện tại của bạn
        }

        await TeacherQuiz.create([payload], { session });
      }

      groupIds.push({
        groupId: savedGroup._id,
        value: quizzes.length,
        type: savedGroup.type,
        shuffer: false // (giữ tên cũ để tương thích; khuyến nghị rename -> shuffle trong schema)
      });
    }

    const savedCategory = await Category.create([{
      category: cat.category || cat.categoryName || "Đề",
      instituteCode,
      classId,
      teacherId,
      bundleId: savedBundle._id,
      groupIds
    }], { session }).then(r => r[0]);

    categoryIds.push(savedCategory._id);
  }

  // cập nhật categoryIds vào bundle
  savedBundle.categoryIds = categoryIds;
  await savedBundle.save({ session });
  return savedBundle._id;
}

function basicValidatePreview(preview) {
  if (!preview.bundleName) throw new Error("Thiếu bundleName");
  if (!preview.classId) throw new Error("Thiếu classId");
  if (!preview.teacherId) throw new Error("Thiếu teacherId");
  if (!Array.isArray(preview.categories)) throw new Error("categories phải là mảng");

  for (const cat of preview.categories) {
    if (!Array.isArray(cat.groupQuestions)) throw new Error("groupQuestions phải là mảng");
    for (const g of cat.groupQuestions) {
      if (typeof g.type !== "number") throw new Error("group.type phải là number");
      if (!Array.isArray(g.quizzes)) throw new Error("quizzes phải là mảng");
      for (const q of g.quizzes) {
        if (typeof q.type !== "number") throw new Error("quiz.type phải là number");
        if (q.type === 3) {
          if (!Array.isArray(q.matchingItemsA) || !Array.isArray(q.matchingItemsB)) {
            throw new Error("matchingItemsA/B phải là mảng");
          }
        }
      }
    }
  }
}

// Hàm trợ giúp để tạo prompt chi tiết cho Gemini
const buildGeminiPrompt = (details) => {
    const { bundleName, subject, numCategories, questionCounts, additionalRequirements } = details;

    let structuredRequests = [];

    // Nhóm các câu hỏi thông thường (không cần đoạn văn chung)
    const normalGroupParts = [];
    if (questionCounts.mc > 0) normalGroupParts.push(`${questionCounts.mc} câu hỏi Trắc nghiệm (quiz type 0)`);
    if (questionCounts.essay > 0) normalGroupParts.push(`${questionCounts.essay} câu hỏi Tự luận (quiz type 1)`);
    if (questionCounts.matching > 0) normalGroupParts.push(`${questionCounts.matching} câu hỏi Nối từ (quiz type 3)`);
    if (questionCounts.flashcard > 0) normalGroupParts.push(`${questionCounts.flashcard} câu hỏi Flash Card (quiz type 2)`);

    if (normalGroupParts.length > 0) {
        structuredRequests.push(`- Một nhóm câu hỏi chung (đặt group type là 0) chứa: ${normalGroupParts.join(' và ')}.`);
    }

    // Nhóm các câu hỏi đọc hiểu (mỗi loại một nhóm riêng để có đoạn văn riêng)
    if (questionCounts.reading_mc > 0) {
        structuredRequests.push(`- Một nhóm 'Đọc & Trả lời trắc nghiệm' (group type 3) với một đoạn văn ('comprehension') và ${questionCounts.reading_mc} câu hỏi trắc nghiệm (quiz type 0) về đoạn văn đó.`);
    }
    if (questionCounts.reading_essay > 0) {
        structuredRequests.push(`- Một nhóm 'Đọc & Trả lời tự luận' (group type 1) với một đoạn văn ('comprehension') và ${questionCounts.reading_essay} câu hỏi tự luận (quiz type 1) về đoạn văn đó.`);
    }
    if (questionCounts.reading_fill_blank > 0) {
        structuredRequests.push(`- Một nhóm 'Đọc & Điền từ' (group type 2) với một đoạn văn ('comprehension') có các chỗ trống và ${questionCounts.reading_fill_blank} câu hỏi trắc nghiệm (quiz type 0) để điền vào các chỗ trống đó.`);
    }
    
    const finalRequests = structuredRequests.join('\n');

    const prompt = `
        Bạn là một chuyên gia tạo đề thi AI. Hãy tạo một bộ đề thi hoàn chỉnh dựa trên các yêu cầu sau và trả về kết quả dưới dạng một JSON object duy nhất, không có bất kỳ văn bản giải thích nào khác.

        **Yêu cầu chi tiết:**
        1.  **Tên bộ đề:** "${bundleName}"
        2.  **Môn học:** "${subject}"
        3.  **Số lượng đề thi trong bộ đề:** ${numCategories}
        4.  **Cấu trúc mỗi đề thi:** Mỗi đề phải bao gồm chính xác các nhóm và số lượng câu hỏi như sau:
            ${finalRequests}
        5.  **Yêu cầu bổ sung:** ${additionalRequirements || "Không có"}

        **Định dạng JSON đầu ra BẮT BUỘC:**
        Cấu trúc JSON phải tuân thủ nghiêm ngặt theo mẫu dưới đây.
        - 'categories' là một mảng chứa ${numCategories} đối tượng đề thi.
        - Mỗi 'category' chứa một mảng 'groupQuestions'.
        - Mỗi 'groupQuestion' phải có 'groupName' phù hợp, 'type' chính xác theo yêu cầu, và một mảng 'quizzes'.
        - Đối với các nhóm đọc hiểu, trường 'comprehension' PHẢI chứa một đoạn văn phù hợp. Các nhóm khác để 'comprehension' là chuỗi rỗng.
        - Mảng 'quizzes' phải có **số lượng và loại câu hỏi chính xác** như đã yêu cầu.
        - **QUAN TRỌNG cho câu hỏi Nối từ (quiz type 3):** 'options' phải là mảng rỗng [], 'matchingItemsA' và 'matchingItemsB' là mảng các chuỗi. 'correctanswer' phải là một MẢNG CÁC CẶP ĐÁP ÁN ĐÚNG, ví dụ: [["item A1", "item B2"], ["item A2", "item B1"]].
        - Đảm bảo nội dung câu hỏi và đáp án là tiếng Việt.

        \`\`\`json
        {
          "bundleName": "${bundleName}",
          "categories": [
            {
              "category": "Đề thi mẫu số 1",
              "groupQuestions": [
                {
                  "groupName": "Phần 1: Tổng hợp",
                  "type": 0,
                  "comprehension": "",
                  "quizzes": [
                    {
                      "question": "Câu hỏi trắc nghiệm ví dụ...",
                      "type": 0,
                      "options": ["A", "B", "C", "D"],
                      "correctanswer": "A",
                      "explanation": "Giải thích."
                    }
                  ]
                },
                {
                  "groupName": "Phần 2: Nối từ",
                  "type": 0,
                  "comprehension": "",
                  "quizzes": [
                    {
                        "question": "Nối từ ở cột A với nghĩa tương ứng ở cột B.",
                        "type": 3,
                        "options": [],
                        "matchingItemsA": ["big", "happy", "fast"],
                        "matchingItemsB": ["vui vẻ", "nhanh", "to lớn"],
                        "correctanswer": [
                            ["big", "to lớn"],
                            ["happy", "vui vẻ"],
                            ["fast", "nhanh"]
                        ],
                        "explanation": "Giải thích các cặp từ."
                    }
                  ]
                }
              ]
            }
          ]
        }
        \`\`\`
    `;
    return prompt;
};

// Hàm controller chính
exports.generateBundle = async (req, res) => {
    try {
        const {  classId, instituteCode } = req.body;
        const teacherId =  req.user.userId;
        const prompt = buildGeminiPrompt(req.body);

        const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
        const result = await model.generateContent(prompt);
        const response = await result.response;
        let text = response.text();

        const jsonMatch = text.match(/{[\s\S]*}/);

        if (!jsonMatch) {
            console.error("Gemini response did not contain a valid JSON object. Response:", text);
            throw new Error("Không tìm thấy đối tượng JSON hợp lệ trong phản hồi từ AI.");
        }
        
        const jsonString = jsonMatch[0];
        const generatedData = JSON.parse(jsonString);

        try {
            const categoryIds = [];

            for (const cat of generatedData.categories) {
                const groupIds = [];
                
                for (const group of cat.groupQuestions) {
                    
                    const newGroup = new GroupQuestion({
                        groupName: group.groupName,
                        type: group.type,
                        comprehension: group.comprehension,
                        teacherId,
                    });
                    const savedGroup = await newGroup.save();

                    if (!group.quizzes || !Array.isArray(group.quizzes)) {
                        console.warn(`Group "${group.groupName}" has no quizzes. Skipping.`);
                        continue;
                    }

                    for (const quizData of group.quizzes) {
                        
                        let processedQuizData = { ...quizData };

                        // **FIX: Xử lý dữ liệu cho câu hỏi Nối từ (type 3) trước khi lưu**
                        if (processedQuizData.type === 3) {
                            const { correctanswer, matchingItemsA, matchingItemsB } = processedQuizData;
                            let finalAnswerString = '';

                            if (Array.isArray(correctanswer) && Array.isArray(matchingItemsA) && Array.isArray(matchingItemsB)) {
                                const answerParts = [];
                                for (const pair of correctanswer) {
                                    if (Array.isArray(pair) && pair.length === 2) {
                                        const indexA = matchingItemsA.indexOf(pair[0]);
                                        const indexB = matchingItemsB.indexOf(pair[1]);

                                        if (indexA !== -1 && indexB !== -1) {
                                            // Format: 1-c,2-a,...
                                            const part = `${indexA + 1}-${String.fromCharCode(97 + indexB)}`;
                                            answerParts.push(part);
                                        }
                                    }
                                }
                                finalAnswerString = answerParts.join(',');
                            }
                            
                            processedQuizData.correctanswer = finalAnswerString;
                            processedQuizData.options = []; // Đảm bảo options là mảng rỗng
                        }

                        const newQuiz = new TeacherQuiz({
                            ...processedQuizData, // Sử dụng dữ liệu đã được xử lý
                            groupName: group.groupName,
                            instituteCode,
                            createdBy: teacherId,
                            groupId: savedGroup._id,
                        });
                        await newQuiz.save();
                    }
                    
                    groupIds.push({
                        groupId: savedGroup._id,
                        value: group.quizzes.length, 
                        type: savedGroup.type,
                        shuffer: false
                    });
                }

                const newCategory = new Category({
                    category: cat.category,
                    instituteCode,
                    classId,
                    teacherId,
                    groupIds,
                    bundleId: "dummy" 
                });
                const savedCategory = await newCategory.save();
                categoryIds.push(savedCategory._id);
            }

            const newBundle = new Bundle({
                bundleName: generatedData.bundleName,
                classId,
                teacherId,
                categoryIds,
            });
            const savedBundle = await newBundle.save();

            await Category.updateMany(
                { _id: { $in: categoryIds } },
                { $set: { bundleId: savedBundle._id } }
            );

            res.status(201).json({
                message: 'Bộ đề đã được tạo thành công!',
                bundleId: savedBundle._id,
                bundleName: savedBundle.bundleName,
            });

        } catch (dbError) {
            console.error("Database save error:", dbError);
            throw new Error('Lỗi khi lưu dữ liệu vào cơ sở dữ liệu.');
        }

    } catch (error) {
        console.error('Error in generateBundle:', error);
        res.status(500).json({ message: error.message || 'Lỗi không xác định từ server.' });
    }
};
// POST /ai/generate-preview
// Body: { bundleName, subject, numCategories, questionCounts, additionalRequirements, classId, instituteCode }
exports.generatePreview = async (req, res) => {
  try {
    const teacherId = req.user?.userId; // từ middleware auth
    const {
      bundleName, subject, numCategories,
      questionCounts, additionalRequirements,
      classId, instituteCode
    } = req.body;

    // (1) Build prompt như hiện tại
    const prompt = buildGeminiPrompt({
      bundleName, subject, numCategories,
      questionCounts, additionalRequirements
    });

    // (2) Gọi model và buộc trả JSON
    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
    const result = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json" }
    });

    const text = result.response.text();
    const generated = JSON.parse(text);

    // (3) Bọc meta để FE hiển thị/giữ lại
    return res.status(200).json({
      preview: {
        bundleName: generated.bundleName || bundleName,
        subject,
        classId,
        instituteCode,
        teacherId,
        numCategories,
        categories: generated.categories || []
      }
    });
  } catch (err) {
    return res.status(500).json({ message: err.message || "Generate preview failed" });
  }
};
// POST /ai/save-bundle
// Body: { preview: { bundleName, subject, classId, instituteCode, teacherId, numCategories, categories: [...] } }
exports.saveBundle = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { preview } = req.body;
    if (!preview?.categories?.length) {
      return res.status(400).json({ message: "Không có dữ liệu categories để lưu" });
    }

    // Validate cơ bản (có thể dùng Zod/Joi nếu muốn)
    basicValidatePreview(preview);

    await session.withTransaction(async () => {
      const bundleId = await persistBundleFromPreview(preview, { session });
      return res.status(201).json({
        message: "Bộ đề đã được tạo thành công!",
        bundleId,
        bundleName: preview.bundleName
      });
    });

  } catch (err) {
    return res.status(500).json({ message: err.message || "Save bundle failed" });
  } finally {
    session.endSession();
  }
};
