const repository = require("../repositories/dsNhanGplx.repository");
const DsNhanGplx = require("../models/dsNhanGplx.model");
const DsNhanGplxExcelParser = require("../utils/dsNhanGplxExcelParser");
const connectSQL = require("../configs/sql");

const searchDsNhanGplx = async (filters, page, limit) => {
    const { data, pagination } = await repository.searchDsNhanGplxSql(filters, page, limit);

    return {
        data: DsNhanGplx.formatList(data),
        pagination,
    };
};

const importExcel = async (fileBuffer, ngay_thi) => {
    const parsedRecords = DsNhanGplxExcelParser.parseExcel(fileBuffer);

    const pool = await connectSQL();
    let inserted = 0;
    let updated = 0;

    for (const record of parsedRecords) {
        if (ngay_thi) {
            record.ngay_thi = ngay_thi;
        }

        const existing = await repository.findExistingRecord(pool, record.ho_ten, record.ngay_sinh, record.so_gplx);
        if (existing) {
            await repository.updateRecord(pool, existing.id, record);
            updated++;
        } else {
            await repository.insertRecord(pool, record);
            inserted++;
        }
    }

    return {
        total: parsedRecords.length,
        inserted,
        updated,
    };
};

const updateDaNhanStatus = async (ids, status) => {
    if (!Array.isArray(ids) || ids.length === 0) {
        throw new Error("Danh sách ID không hợp lệ");
    }
    await repository.updateDaNhan(ids, status);
    return true;
};

const httpErr = (status, message) => Object.assign(new Error(message), { status, statusCode: status });
const sach = (v) => (v === undefined || v === null ? "" : String(v).trim());

const editRecord = async (id, body = {}) => {
    const rid = Number(id);
    if (!Number.isInteger(rid) || rid <= 0) throw httpErr(400, "ID không hợp lệ");
    const record = {
        ho_ten: sach(body.ho_ten),
        ngay_sinh: sach(body.ngay_sinh),
        so_gplx: sach(body.so_gplx),
        dia_chi: sach(body.dia_chi),
        ghi_chu: sach(body.ghi_chu),
        ngay_thi: sach(body.ngay_thi),
        da_nhan: body.da_nhan === true || body.da_nhan === 1 || body.da_nhan === "true",
    };
    if (!record.ho_ten) throw httpErr(400, "Vui lòng nhập tên học viên");
    const n = await repository.editRecord(rid, record);
    if (!n) throw httpErr(404, "Không tìm thấy bản ghi");
    return true;
};

const deleteRecords = async (ids) => {
    const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
    if (!list.length) throw httpErr(400, "Danh sách ID không hợp lệ");
    return repository.deleteRecords(list);
};

const getDistinctDates = async () => {
    return await repository.getDistinctDatesSql();
};

module.exports = {
    searchDsNhanGplx,
    importExcel,
    updateDaNhanStatus,
    getDistinctDates,
    editRecord,
    deleteRecords,
};
