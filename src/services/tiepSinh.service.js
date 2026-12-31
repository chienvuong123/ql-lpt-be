"use strict";

/**
 * Tổ tiếp sinh — tiếp nhận hồ sơ học viên hạng mô tô (giai đoạn 1, chưa có kế toán).
 *
 * Luồng:
 *  1. HV tự khai (quét QR biểu mẫu / máy tính tại phòng) -> Google Sheet -> đồng bộ về đây
 *     NV quét CCCD -> bổ sung trường thiếu -> lưu thẳng DB
 *  2. Hồ sơ hiển thị trên web app ở trạng thái "Chờ duyệt"
 *  3. NV tiếp sinh đối chiếu CCCD, chụp ảnh, duyệt theo thứ tự thời gian nộp
 *  4. Bấm "Duyệt in" -> in hồ sơ cho học viên ký
 */

const mssql = require("mssql");
const connectSQL = require("../configs/sql");
const googleSheetService = require("./googleSheet.service");
const Parser = require("../utils/googleSheetA1ExcelParser");
const { normalizeCccd } = require("../utils/cccd.util");
const { luuAnh, luuMinhChung, docAnh, xoaAnh } = require("../helpers/anhTiepSinh.helper");

// Hồ sơ tách 2 bảng: Tiếp sinh tự tiếp nhận / Đào tạo nhập DS hàng loạt (màn Vào khóa).
// TABLE = VIEW gộp 2 bảng cho Kế toán, Vào khóa, lớp... (sửa / xoá qua VIEW được trigger chuyển về đúng bảng gốc).
const TS_TABLE = "ho_so_tiep_sinh";
const DT_TABLE = "ho_so_dao_tao";
const TABLE = "ho_so_hoc_vien";
const DT_ID_BAT_DAU = 100000000; // id hồ sơ Đào tạo tách dải riêng -> không trùng id hồ sơ Tiếp sinh (phiếu thu, lịch sử... nối theo id)
// Bảng giá theo thời gian áp dụng (Kế toán cài đặt): mỗi dòng 1 biểu giá từ tu_ngay đến den_ngay (NULL = chưa có thời hạn).
// Mô tô và ô tô cấu hình riêng (cột loai), mỗi loại có chuỗi thời gian riêng.
const BANG_GIA_TABLE = "bang_gia_hoc_phi";
const GIA_COLS = ["gia_a1", "gia_a_con_tay", "gia_a_tay_ga", "gia_b1", "gia_b2", "gia_c1", "phi_kham_suc_khoe", "giam_tru_gplx"];
const GIA_THEO_LOAI = {
  moto: ["gia_a1", "gia_a_con_tay", "gia_a_tay_ga", "phi_kham_suc_khoe", "giam_tru_gplx"],
  oto: ["gia_b1", "gia_b2", "gia_c1", "phi_kham_suc_khoe"],
};
const LOAI_GIA = { moto: "mô tô", oto: "ô tô" };
// Các khoản thu của 1 hạng: Học phí + Phí SK + Phí SH + Phí GPLX + Phí khác = Phải thu (bật / tắt từng khoản theo biểu giá)
// Phí SK chỉ thu khi học viên khám theo lịch trung tâm.
const KHOAN_THU = ["hoc_phi", "phi_sk", "phi_sh", "phi_gplx", "phi_khac"];
// Ô tô: khoản tiếp sinh thu tại quầy (TSHS = phi_khac, TSSK = phi_sk); học phí do kế toán thu
const KHOAN_TS_OTO = ["phi_sk", "phi_khac"];
const TEN_KHOAN = { hoc_phi: "Học phí", phi_sk: "Phí SK", phi_sh: "Phí SH", phi_gplx: "Phí GPLX", phi_khac: "Phí khác" };
const HANG_THEO_LOAI = { moto: ["gia_a1", "gia_a_con_tay", "gia_a_tay_ga"], oto: ["gia_b1", "gia_b2", "gia_c1"] };
const TEN_HANG_GIA = { gia_a1: "A1", gia_a_con_tay: "A côn tay", gia_a_tay_ga: "A tay ga", gia_b1: "B1", gia_b2: "B2", gia_c1: "C1" };
/**
 * Bảng giá ô tô theo đầu mối (chi_tiet.kieu = "dau_moi"): học phí theo hạng × loại đầu mối (TT / LK / CBNV)
 * + phí chung: TS-HS (phí hồ sơ, lưu ở khoản "phi_khac") và TS-SK (phí sức khoẻ, khoản "phi_sk", chỉ thu khi khám theo lịch trung tâm).
 * Mã tính tiền: B (= B2 số sàn), B01 (= B1 số tự động), C1 + TT / LK / CBNV; TSHS, TSSK.
 */
const KIEU_DAU_MOI = "dau_moi";
const LOAI_DAU_MOI = ["TT", "LK", "CBNV"];
const MA_HANG_OTO = { gia_b2: "B", gia_b1: "B01", gia_c1: "C1" };
const cotHocPhi = (ldm) => (ldm === "LK" ? "hoc_phi_lk" : ldm === "CBNV" ? "hoc_phi_cbnv" : "hoc_phi");
/** Mã tính tiền của dòng thêm (vd C1 + KM -> C1KM) */
const maDongThem = (d) => `${MA_HANG_OTO[d.hang] || ""}${d.loai || ""}`;
/**
 * Học phí ô tô của hồ sơ theo bảng giá kiểu "dau_moi":
 * hồ sơ có mã tính tiền riêng (ma_tinh_tien) khớp 1 dòng thêm của hạng -> giá dòng đó;
 * không có -> giá theo loại đầu mối TT / LK / CBNV.
 */
function hocPhiOto(ct, key, hs) {
  const ma = String(hs?.ma_tinh_tien || "").toUpperCase();
  if (ma) {
    const rieng = (ct.dong_them || []).find((d) => d.hang === key && maDongThem(d) === ma);
    if (rieng) return rieng.hoc_phi ?? null;
  }
  return ct.hang?.[key]?.[cotHocPhi(loaiDauMoiHs(hs))] ?? null;
}
/** Loại đầu mối của hồ sơ: đã lưu -> dùng; chưa -> có tên đầu mối (khác TT) là LK, không thì TT */
const loaiDauMoiHs = (hs) => {
  const v = String(hs?.loai_dau_moi || "").toUpperCase();
  if (LOAI_DAU_MOI.includes(v)) return v;
  return hs?.dau_moi && String(hs.dau_moi).trim() !== DAU_MOI_MAC_DINH ? "LK" : "TT";
};
/** Mã tính tiền đang áp dụng cho HV ô tô: mã riêng (dòng thêm có trong bảng giá) hoặc tự động hạng + loại đầu mối */
function maHieuLucOto(ct, key, hs) {
  const ma = String(hs?.ma_tinh_tien || "").toUpperCase();
  if (ma && (ct.dong_them || []).some((d) => d.hang === key && maDongThem(d) === ma)) return ma;
  return MA_HANG_OTO[key] ? `${MA_HANG_OTO[key]}${loaiDauMoiHs(hs)}` : null;
}
const LS_BANG_GIA_TABLE = "bang_gia_hoc_phi_lich_su";

const KEY_OTO = ["gia_b1", "gia_b2", "gia_c1"];
const LOG_TABLE = "ho_so_tiep_sinh_log";
const CFG_TABLE = "tiep_sinh_cau_hinh";
// Danh sách đầu mối tuyển sinh chuẩn (NV tiếp sinh đã nhập) — để gợi ý lần sau
const DAU_MOI_TABLE = "tiep_sinh_dau_moi";
// Nhật ký hồ sơ đã xoá (thống kê "Đã xoá" + tra cứu lại)
const XOA_TABLE = "ho_so_tiep_sinh_da_xoa";
// Các đợt gửi dữ liệu lên kế toán
const NOP_KT_TABLE = "tiep_sinh_nop_ke_toan";
// Yêu cầu chuyển hạng gửi kế toán duyệt
const CHUYEN_HANG_TABLE = "tiep_sinh_chuyen_hang";
// HV không ghi đầu mối -> mặc định trung tâm
const DAU_MOI_MAC_DINH = "TT";

const TRANG_THAI = {
  CHO_DUYET: "cho_duyet",
  CAN_BO_SUNG: "can_bo_sung",
  DA_DUYET: "da_duyet",
  DA_IN: "da_in",
  BO_HOC: "bo_hoc",
};

// Trường bắt buộc trước khi duyệt
const REQUIRED_FIELDS = [
  ["ho_ten", "Họ và tên"],
  ["ngay_sinh", "Ngày sinh"],
  ["cccd", "Số CCCD"],
  ["ngay_cap_cccd", "Ngày cấp CCCD"],
  ["dia_chi", "Địa chỉ thường trú"],
  ["hang", "Hạng đăng ký"],
  ["co_anh", "Ảnh chân dung"],
];

// Các trường được phép ghi từ client
const EDITABLE = {
  ho_ten: mssql.NVarChar(255),
  gioi_tinh: mssql.NVarChar(10),
  cccd: mssql.VarChar(20),
  cmnd_cu: mssql.VarChar(20),
  noi_cap: mssql.NVarChar(255),
  dien_thoai: mssql.VarChar(30),
  email: mssql.NVarChar(255),
  dia_chi: mssql.NVarChar(500),
  noi_o_hien_tai: mssql.NVarChar(500),
  quoc_tich: mssql.NVarChar(50),
  hang: mssql.NVarChar(10),
  khoa_hoc: mssql.NVarChar(255),
  dia_diem_hoc: mssql.NVarChar(255),
  dau_moi: mssql.NVarChar(255),
  // Loại đầu mối: LK (giáo viên liên kết) | TT (trung tâm) | CBNV (cán bộ nhân viên); dau_moi_khai = đầu mối HV tự khai trên form
  loai_dau_moi: mssql.VarChar(10),
  dau_moi_khai: mssql.NVarChar(255),
  // Mã tính tiền riêng (dòng thêm của bảng giá ô tô, vd C1KM); trống = tự động theo hạng + loại đầu mối
  ma_tinh_tien: mssql.VarChar(30),
  // CTV nộp hộ (nếu có) + id giáo viên đầu mối trong DS giáo viên
  ctv: mssql.NVarChar(255),
  dau_moi_gv_id: mssql.Int,
  ghi_chu: mssql.NVarChar(1000),
  // theo Google Form: "Hạng A1" | "Hạng A - Xe côn tay (A)" | "Hạng A - Xe tay ga (A.02)"
  loai_hinh: mssql.NVarChar(100),
  // "Khám theo lịch trung tâm" | "Tự khám - tự nộp"
  kham_suc_khoe: mssql.NVarChar(100),
  // số tiền phải thu nhập tay (để trống = tính theo bảng giá trong cấu hình)
  tong_thu: mssql.Int,
  // GPLX ô tô đã có (hạng / số / ngày cấp) — có thì được giảm trừ theo bảng giá
  gplx_hang: mssql.NVarChar(20),
  gplx_so: mssql.VarChar(20),
};
// ngay_kham: ngày HV tự đi khám sức khoẻ (khi chọn "Tự khám - tự nộp")
const DATE_FIELDS = ["ngay_sinh", "ngay_cap_cccd", "gplx_ngay_cap", "ngay_kham"];

let _initPromise = null;

function ensureTables() {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    const pool = await connectSQL();
    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${TS_TABLE}')
      BEGIN
        CREATE TABLE ${TS_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          ma_ho_so VARCHAR(30) NULL,
          so_thu_tu INT NULL,
          ho_ten NVARCHAR(255) NOT NULL,
          ngay_sinh DATE NULL,
          gioi_tinh NVARCHAR(10) NULL,
          cccd VARCHAR(20) NULL,
          cmnd_cu VARCHAR(20) NULL,
          ngay_cap_cccd DATE NULL,
          noi_cap NVARCHAR(255) NULL,
          dien_thoai VARCHAR(30) NULL,
          email NVARCHAR(255) NULL,
          dia_chi NVARCHAR(500) NULL,
          noi_o_hien_tai NVARCHAR(500) NULL,
          quoc_tich NVARCHAR(50) NULL,
          hang NVARCHAR(10) NULL,
          khoa_hoc NVARCHAR(255) NULL,
          dia_diem_hoc NVARCHAR(255) NULL,
          dau_moi NVARCHAR(255) NULL,
          ghi_chu NVARCHAR(1000) NULL,
          nguon VARCHAR(20) NOT NULL DEFAULT 'cccd',
          nguon_ref NVARCHAR(100) NULL,
          anh_chan_dung VARCHAR(MAX) NULL,
          da_doi_chieu_cccd BIT NOT NULL DEFAULT 0,
          trang_thai VARCHAR(20) NOT NULL DEFAULT 'cho_duyet',
          ly_do_bo_sung NVARCHAR(500) NULL,
          nguoi_tiep_nhan NVARCHAR(255) NULL,
          nguoi_duyet NVARCHAR(255) NULL,
          thoi_gian_khai DATETIME NOT NULL DEFAULT GETDATE(),
          duyet_at DATETIME NULL,
          in_at DATETIME NULL,
          so_lan_in INT NOT NULL DEFAULT 0,
          created_at DATETIME NOT NULL DEFAULT GETDATE(),
          updated_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        CREATE INDEX IX_${TS_TABLE}_cccd ON ${TS_TABLE}(cccd);
        CREATE INDEX IX_${TS_TABLE}_thoi_gian_khai ON ${TS_TABLE}(thoi_gian_khai) INCLUDE (trang_thai, hang);
        CREATE INDEX IX_${TS_TABLE}_trang_thai ON ${TS_TABLE}(trang_thai, thoi_gian_khai);
      END

      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${LOG_TABLE}')
      BEGIN
        CREATE TABLE ${LOG_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          ho_so_id INT NOT NULL,
          hanh_dong VARCHAR(30) NOT NULL,
          noi_dung NVARCHAR(1000) NULL,
          nguoi NVARCHAR(255) NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        CREATE INDEX IX_${LOG_TABLE}_ho_so ON ${LOG_TABLE}(ho_so_id);
      END

      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${CFG_TABLE}')
      BEGIN
        CREATE TABLE ${CFG_TABLE} (
          khoa VARCHAR(100) PRIMARY KEY,
          gia_tri NVARCHAR(MAX) NULL,
          updated_at DATETIME NOT NULL DEFAULT GETDATE()
        );
      END

      IF COL_LENGTH('${TS_TABLE}', 'loai_hinh') IS NULL ALTER TABLE ${TS_TABLE} ADD loai_hinh NVARCHAR(100) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'kham_suc_khoe') IS NULL ALTER TABLE ${TS_TABLE} ADD kham_suc_khoe NVARCHAR(100) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'tong_thu') IS NULL ALTER TABLE ${TS_TABLE} ADD tong_thu INT NULL;

      -- Mã hồ sơ cũ "HSyyyyMMdd001" -> mã mới "yyMMddXXXX"
      UPDATE ${TS_TABLE}
        SET ma_ho_so = CONCAT(FORMAT(thoi_gian_khai, 'yyMMdd'), RIGHT('0000' + CAST(so_thu_tu AS VARCHAR(10)), 4))
        WHERE ma_ho_so LIKE 'HS%' AND so_thu_tu IS NOT NULL;

      -- Nghiệp vụ sau duyệt: chuyển học phí / phí khám, chuyển hạng, bỏ học
      IF COL_LENGTH('${TS_TABLE}', 'tien_duoc_chuyen') IS NULL ALTER TABLE ${TS_TABLE} ADD tien_duoc_chuyen INT NOT NULL DEFAULT 0;
      IF COL_LENGTH('${TS_TABLE}', 'bo_hoc_at') IS NULL ALTER TABLE ${TS_TABLE} ADD bo_hoc_at DATETIME NULL;
      IF COL_LENGTH('${TS_TABLE}', 'ly_do_bo_hoc') IS NULL ALTER TABLE ${TS_TABLE} ADD ly_do_bo_hoc NVARCHAR(500) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'da_vao_khoa') IS NULL ALTER TABLE ${TS_TABLE} ADD da_vao_khoa BIT NULL;
      -- Duyệt có điều kiện: vẫn duyệt/in nhưng hồ sơ còn thiếu/sai -> nằm trong mục "Cần bổ sung"
      IF COL_LENGTH('${TS_TABLE}', 'can_bo_sung_sau') IS NULL ALTER TABLE ${TS_TABLE} ADD can_bo_sung_sau BIT NOT NULL DEFAULT 0;
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${XOA_TABLE}')
      BEGIN
        CREATE TABLE ${XOA_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          ho_so_id INT NOT NULL,
          ma_ho_so VARCHAR(30) NULL,
          ho_ten NVARCHAR(255) NULL,
          cccd VARCHAR(20) NULL,
          dien_thoai VARCHAR(30) NULL,
          loai_hinh NVARCHAR(100) NULL,
          trang_thai VARCHAR(20) NULL,
          thoi_gian_khai DATETIME NULL,
          du_lieu NVARCHAR(MAX) NULL,
          nguoi_xoa NVARCHAR(255) NULL,
          xoa_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        CREATE INDEX IX_${XOA_TABLE}_xoa_at ON ${XOA_TABLE}(xoa_at);
      END
      IF COL_LENGTH('${TS_TABLE}', 'ngay_kham') IS NULL ALTER TABLE ${TS_TABLE} ADD ngay_kham DATE NULL;
      IF COL_LENGTH('${TS_TABLE}', 'gplx_hang') IS NULL ALTER TABLE ${TS_TABLE} ADD gplx_hang NVARCHAR(20) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'gplx_so') IS NULL ALTER TABLE ${TS_TABLE} ADD gplx_so VARCHAR(20) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'gplx_ngay_cap') IS NULL ALTER TABLE ${TS_TABLE} ADD gplx_ngay_cap DATE NULL;
      -- Nhập DS hàng loạt từ màn Vào khóa: vào thẳng danh sách xếp lớp, không chờ kế toán thu phí
      IF COL_LENGTH('${TS_TABLE}', 'nhap_vao_khoa') IS NULL ALTER TABLE ${TS_TABLE} ADD nhap_vao_khoa BIT NULL;
      IF COL_LENGTH('${LOG_TABLE}', 'so_tien') IS NULL ALTER TABLE ${LOG_TABLE} ADD so_tien INT NULL;
      IF COL_LENGTH('${LOG_TABLE}', 'doi_tac_id') IS NULL ALTER TABLE ${LOG_TABLE} ADD doi_tac_id INT NULL;

      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${DAU_MOI_TABLE}')
      BEGIN
        CREATE TABLE ${DAU_MOI_TABLE} (
          ten NVARCHAR(255) NOT NULL PRIMARY KEY,
          so_lan INT NOT NULL DEFAULT 0,
          updated_at DATETIME NOT NULL DEFAULT GETDATE()
        );
        INSERT INTO ${DAU_MOI_TABLE}(ten, so_lan) VALUES (N'${DAU_MOI_MAC_DINH}', 0);
      END
      UPDATE ${TS_TABLE} SET dau_moi = N'${DAU_MOI_MAC_DINH}' WHERE dau_moi IS NULL OR LTRIM(RTRIM(dau_moi)) = '';

      -- Nộp kế toán: mỗi lần gửi = 1 đợt; hồ sơ đã gửi ghi lại đợt + thời điểm
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${NOP_KT_TABLE}')
      BEGIN
        CREATE TABLE ${NOP_KT_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          nguoi NVARCHAR(255) NULL,
          ghi_chu NVARCHAR(1000) NULL,
          so_hv INT NOT NULL DEFAULT 0,
          tong_tien BIGINT NOT NULL DEFAULT 0,
          tu_ngay DATE NULL,
          den_ngay DATE NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE()
        );
      END
      IF COL_LENGTH('${TS_TABLE}', 'nop_kt_at') IS NULL ALTER TABLE ${TS_TABLE} ADD nop_kt_at DATETIME NULL;
      IF COL_LENGTH('${TS_TABLE}', 'nop_kt_dot') IS NULL ALTER TABLE ${TS_TABLE} ADD nop_kt_dot INT NULL;
      IF COL_LENGTH('${TS_TABLE}', 'nop_kt_so_tien') IS NULL ALTER TABLE ${TS_TABLE} ADD nop_kt_so_tien INT NULL;
      -- Kế toán duyệt thu -> khoá dữ liệu hồ sơ (tiếp sinh không sửa được nữa)
      IF COL_LENGTH('${TS_TABLE}', 'kt_duyet_at') IS NULL ALTER TABLE ${TS_TABLE} ADD kt_duyet_at DATETIME NULL;
      IF COL_LENGTH('${TS_TABLE}', 'kt_nguoi_duyet') IS NULL ALTER TABLE ${TS_TABLE} ADD kt_nguoi_duyet NVARCHAR(255) NULL;
      -- Bỏ học: tiếp sinh báo kế toán (theo đợt gửi) -> kế toán duyệt -> học phí về 0 (giữ số tiền cũ)
      -- Ẩn khỏi "Hàng đợi tiếp nhận" (HV làm thủ tục trước, đến sau)
      IF COL_LENGTH('${TS_TABLE}', 'an_hang_doi') IS NULL ALTER TABLE ${TS_TABLE} ADD an_hang_doi BIT NOT NULL DEFAULT 0;
      IF COL_LENGTH('${TS_TABLE}', 'bo_hoc_dot') IS NULL ALTER TABLE ${TS_TABLE} ADD bo_hoc_dot INT NULL;
      -- Bỏ học "giữ lại để chuyển cho HV khác": HV nhận học phí (kế toán duyệt bỏ học -> chuyển học phí sang HV này)
      IF COL_LENGTH('${TS_TABLE}', 'bo_hoc_chuyen_den') IS NULL ALTER TABLE ${TS_TABLE} ADD bo_hoc_chuyen_den INT NULL;
      IF COL_LENGTH('${TS_TABLE}', 'kt_bo_hoc_at') IS NULL ALTER TABLE ${TS_TABLE} ADD kt_bo_hoc_at DATETIME NULL;
      IF COL_LENGTH('${TS_TABLE}', 'kt_bo_hoc_nguoi') IS NULL ALTER TABLE ${TS_TABLE} ADD kt_bo_hoc_nguoi NVARCHAR(255) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'kt_bo_hoc_ghi_chu') IS NULL ALTER TABLE ${TS_TABLE} ADD kt_bo_hoc_ghi_chu NVARCHAR(500) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'bo_hoc_so_tien_cu') IS NULL ALTER TABLE ${TS_TABLE} ADD bo_hoc_so_tien_cu INT NULL;
      -- Học viên vào lớp đã khai giảng -> khoá dữ liệu hồ sơ (thay cho mốc kế toán duyệt thu)
      IF COL_LENGTH('${TS_TABLE}', 'khai_giang_at') IS NULL ALTER TABLE ${TS_TABLE} ADD khai_giang_at DATETIME NULL;
      -- Chiết khấu (giảm trừ lệ phí, VNĐ) — tiếp sinh hoặc kế toán nhập
      IF COL_LENGTH('${TS_TABLE}', 'chiet_khau') IS NULL ALTER TABLE ${TS_TABLE} ADD chiet_khau INT NOT NULL DEFAULT 0;
      IF COL_LENGTH('${TS_TABLE}', 'chiet_khau_phong') IS NULL ALTER TABLE ${TS_TABLE} ADD chiet_khau_phong NVARCHAR(50) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'chiet_khau_nguoi') IS NULL ALTER TABLE ${TS_TABLE} ADD chiet_khau_nguoi NVARCHAR(255) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'chiet_khau_at') IS NULL ALTER TABLE ${TS_TABLE} ADD chiet_khau_at DATETIME NULL;
      -- Mã hồ sơ cũ (yyMMddXXXX) giữ lại để QR đã in vẫn quét được
      IF COL_LENGTH('${TS_TABLE}', 'ma_ho_so_cu') IS NULL ALTER TABLE ${TS_TABLE} ADD ma_ho_so_cu VARCHAR(30) NULL;
      -- Cột của Vào khóa / lớp học (trước đây các màn đó tự thêm) — thêm ở đây để bảng Đào tạo + VIEW gộp đủ cột
      IF COL_LENGTH('${TS_TABLE}', 'lop_id') IS NULL ALTER TABLE ${TS_TABLE} ADD lop_id INT NULL;
      IF COL_LENGTH('${TS_TABLE}', 'xep_lop_at') IS NULL ALTER TABLE ${TS_TABLE} ADD xep_lop_at DATETIME NULL;
      IF COL_LENGTH('${TS_TABLE}', 'nhom_id') IS NULL ALTER TABLE ${TS_TABLE} ADD nhom_id INT NULL;
      IF COL_LENGTH('${TS_TABLE}', 'thoi_gian_kham') IS NULL ALTER TABLE ${TS_TABLE} ADD thoi_gian_kham DATETIME NULL;
      IF COL_LENGTH('${TS_TABLE}', 'sat_hach_at') IS NULL ALTER TABLE ${TS_TABLE} ADD sat_hach_at DATETIME NULL;
      IF COL_LENGTH('${TS_TABLE}', 'hoan_thanh_at') IS NULL ALTER TABLE ${TS_TABLE} ADD hoan_thanh_at DATETIME NULL;
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_${TS_TABLE}_lop_id')
        EXEC('CREATE INDEX IX_${TS_TABLE}_lop_id ON ${TS_TABLE}(lop_id)');
      -- Mã đợt gửi: TS + yyMMddHHmmss (thời điểm gửi)
      IF COL_LENGTH('${NOP_KT_TABLE}', 'ma_dot') IS NULL ALTER TABLE ${NOP_KT_TABLE} ADD ma_dot VARCHAR(30) NULL;
      -- Bên gửi đợt lên kế toán: tiep_sinh (mặc định, NULL) | dao_tao (nhập DS hàng loạt ở màn Vào khóa)
      IF COL_LENGTH('${NOP_KT_TABLE}', 'nguon') IS NULL ALTER TABLE ${NOP_KT_TABLE} ADD nguon VARCHAR(20) NULL;
      -- Chuyển hạng đã gửi kế toán: chờ KT duyệt (cùng giá: chỉ báo; chênh giá: thu thêm / hoàn tiền)
      -- cho_kt_chuyen_hang = id yêu cầu đang chặn (chênh giá) -> HV chưa hiện ở danh sách Đào tạo
      IF COL_LENGTH('${TS_TABLE}', 'cho_kt_chuyen_hang') IS NULL ALTER TABLE ${TS_TABLE} ADD cho_kt_chuyen_hang INT NULL;
      -- Đầu mối tuyển sinh: loại (LK / TT / CBNV) + tên HV tự khai trên form (hiện trong ngoặc để NV đối chiếu)
      IF COL_LENGTH('${TS_TABLE}', 'loai_dau_moi') IS NULL ALTER TABLE ${TS_TABLE} ADD loai_dau_moi VARCHAR(10) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'dau_moi_khai') IS NULL ALTER TABLE ${TS_TABLE} ADD dau_moi_khai NVARCHAR(255) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'ma_tinh_tien') IS NULL ALTER TABLE ${TS_TABLE} ADD ma_tinh_tien VARCHAR(30) NULL;
      -- CTV (cộng tác viên của thầy nộp hồ sơ hộ) + giáo viên đầu mối (id trong DS giáo viên, phân biệt trùng tên)
      IF COL_LENGTH('${TS_TABLE}', 'ctv') IS NULL ALTER TABLE ${TS_TABLE} ADD ctv NVARCHAR(255) NULL;
      IF COL_LENGTH('${TS_TABLE}', 'dau_moi_gv_id') IS NULL ALTER TABLE ${TS_TABLE} ADD dau_moi_gv_id INT NULL;
      -- Khám theo lịch trung tâm: thời điểm học viên đã nhận phiếu khám
      IF COL_LENGTH('${TS_TABLE}', 'kham_nhan_phieu_at') IS NULL ALTER TABLE ${TS_TABLE} ADD kham_nhan_phieu_at DATETIME NULL;
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${CHUYEN_HANG_TABLE}')
      BEGIN
        CREATE TABLE ${CHUYEN_HANG_TABLE} (
          id INT IDENTITY(1,1) PRIMARY KEY,
          ho_so_id INT NOT NULL,
          tu_loai_hinh NVARCHAR(100) NULL,
          den_loai_hinh NVARCHAR(100) NULL,
          phai_thu_cu INT NULL,
          phai_thu_moi INT NULL,
          chenh INT NOT NULL DEFAULT 0,
          da_thu INT NOT NULL DEFAULT 0,
          chan BIT NOT NULL DEFAULT 0,
          trang_thai VARCHAR(20) NOT NULL DEFAULT 'cho_duyet',
          ghi_chu NVARCHAR(500) NULL,
          nguoi_gui NVARCHAR(255) NULL,
          created_at DATETIME NOT NULL DEFAULT GETDATE(),
          kt_xu_ly VARCHAR(20) NULL,
          kt_so_tien INT NULL,
          kt_ghi_chu NVARCHAR(500) NULL,
          kt_nguoi NVARCHAR(255) NULL,
          kt_at DATETIME NULL
        );
        CREATE INDEX IX_${CHUYEN_HANG_TABLE}_ho_so ON ${CHUYEN_HANG_TABLE}(ho_so_id);
        CREATE INDEX IX_${CHUYEN_HANG_TABLE}_tt ON ${CHUYEN_HANG_TABLE}(trang_thai, created_at);
      END
      -- Ảnh minh chứng chuyển hạng (JSON danh sách "file:minh-chung/...")
      IF COL_LENGTH('${CHUYEN_HANG_TABLE}', 'anh_minh_chung') IS NULL ALTER TABLE ${CHUYEN_HANG_TABLE} ADD anh_minh_chung NVARCHAR(MAX) NULL;
    `);
    // Đổi mã đợt kiểu cũ "TS-yyMMdd-NN" sang "TSyyMMddHHmmss"
    await pool.request().query(`
      UPDATE n SET ma_dot = CONCAT('TS', FORMAT(n.created_at, 'yyMMddHHmmss'),
          CASE WHEN x.rn > 1 THEN CONCAT('-', x.rn) ELSE '' END)
      FROM ${NOP_KT_TABLE} n
      JOIN (SELECT id, ROW_NUMBER() OVER (PARTITION BY FORMAT(created_at, 'yyMMddHHmmss') ORDER BY id) AS rn FROM ${NOP_KT_TABLE}) x ON x.id = n.id
      WHERE n.ma_dot IS NULL OR n.ma_dot LIKE 'TS-%';
    `);
    await doiMaHoSoCu(pool);
    await taoBangDaoTao(pool);
    await taoBangGia(pool);
  })().catch((err) => {
    _initPromise = null;
    throw err;
  });
  return _initPromise;
}

/**
 * Bảng hồ sơ Đào tạo (nhập DS hàng loạt ở Vào khóa) — cùng cấu trúc bảng Tiếp sinh, id dải riêng.
 * - Thêm cột còn thiếu theo bảng Tiếp sinh (các màn khác thêm cột vào bảng Tiếp sinh)
 * - VIEW gộp ho_so_hoc_vien + trigger INSTEAD OF UPDATE / DELETE chuyển thao tác về đúng bảng gốc
 * - Chuyển hồ sơ nhập hàng loạt cũ (đang nằm ở bảng Tiếp sinh) sang, giữ nguyên id
 */
async function taoBangDaoTao(pool) {
  const docCot = async (t) => (await pool.request().input("t", mssql.NVarChar(128), t).query(`
    SELECT c.name, ty.name AS kieu, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, dc.definition AS mac_dinh
    FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
    LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
    WHERE c.object_id = OBJECT_ID(@t) ORDER BY c.column_id`)).recordset;
  const kieu = (c) => {
    const k = c.kieu.toLowerCase();
    if (["varchar", "char", "varbinary", "binary"].includes(k)) return `${k}(${c.max_length === -1 ? "MAX" : c.max_length})`;
    if (["nvarchar", "nchar"].includes(k)) return `${k}(${c.max_length === -1 ? "MAX" : c.max_length / 2})`;
    if (["decimal", "numeric"].includes(k)) return `${k}(${c.precision},${c.scale})`;
    if (["datetime2", "time", "datetimeoffset"].includes(k)) return `${k}(${c.scale})`;
    return k;
  };
  // cột NOT NULL không có mặc định -> để NULL được (thêm vào bảng đã có dữ liệu)
  const dinhNghia = (c) => `[${c.name}] ${kieu(c)} ${c.is_nullable || !c.mac_dinh ? "NULL" : "NOT NULL"}${c.mac_dinh ? ` DEFAULT ${c.mac_dinh}` : ""}`;

  const ts = await docCot(TS_TABLE);
  const khac = ts.filter((c) => c.name !== "id");
  let dt = await docCot(DT_TABLE);
  if (!dt.length) {
    await pool.request().query(`
      CREATE TABLE ${DT_TABLE} (id INT IDENTITY(${DT_ID_BAT_DAU},1) PRIMARY KEY, ${khac.map(dinhNghia).join(", ")});
      CREATE INDEX IX_${DT_TABLE}_cccd ON ${DT_TABLE}(cccd);
      CREATE INDEX IX_${DT_TABLE}_lop_id ON ${DT_TABLE}(lop_id);
      CREATE INDEX IX_${DT_TABLE}_trang_thai ON ${DT_TABLE}(trang_thai, thoi_gian_khai);`);
    dt = await docCot(DT_TABLE);
  } else {
    const co = new Set(dt.map((c) => c.name));
    const thieu = khac.filter((c) => !co.has(c.name));
    if (thieu.length) {
      await pool.request().query(thieu.map((c) => `ALTER TABLE ${DT_TABLE} ADD ${dinhNghia(c)};`).join("\n"));
      dt = await docCot(DT_TABLE);
    }
  }

  // VIEW + trigger: tạo lại khi cột đổi (hoặc chưa có)
  const cot = ts.map((c) => `[${c.name}]`);
  const viewCot = (await docCot(TABLE)).map((c) => `[${c.name}]`).join(",");
  const coTrigger = (await pool.request().query(`
    SELECT COUNT(*) AS n FROM sys.triggers WHERE parent_id = OBJECT_ID('${TABLE}')
      AND name IN ('tr_${TABLE}_sua', 'tr_${TABLE}_xoa')`)).recordset[0].n === 2;
  if (viewCot !== cot.join(",") || !coTrigger) {
    const set = khac.map((c) => `t.[${c.name}] = i.[${c.name}]`).join(", ");
    await pool.request().query(`IF OBJECT_ID('${TABLE}', 'V') IS NOT NULL DROP VIEW ${TABLE};`);
    await pool.request().query(`CREATE VIEW ${TABLE} AS
      SELECT ${cot.join(", ")} FROM ${TS_TABLE}
      UNION ALL
      SELECT ${cot.join(", ")} FROM ${DT_TABLE};`);
    await pool.request().query(`CREATE TRIGGER tr_${TABLE}_sua ON ${TABLE} INSTEAD OF UPDATE AS
      BEGIN
        SET NOCOUNT ON;
        UPDATE t SET ${set} FROM ${TS_TABLE} t JOIN inserted i ON i.id = t.id;
        UPDATE t SET ${set} FROM ${DT_TABLE} t JOIN inserted i ON i.id = t.id;
      END`);
    await pool.request().query(`CREATE TRIGGER tr_${TABLE}_xoa ON ${TABLE} INSTEAD OF DELETE AS
      BEGIN
        SET NOCOUNT ON;
        DELETE t FROM ${TS_TABLE} t JOIN deleted d ON d.id = t.id;
        DELETE t FROM ${DT_TABLE} t JOIN deleted d ON d.id = t.id;
      END`);
    console.log(`[tiepSinh] Tạo VIEW ${TABLE} gộp ${TS_TABLE} + ${DT_TABLE} (${cot.length} cột)`);
  }

  // Hồ sơ nhập DS hàng loạt trước khi tách bảng -> chuyển sang bảng Đào tạo (giữ id: phiếu thu, lịch sử, đợt KT vẫn khớp)
  const r = await pool.request().query(`
    IF EXISTS (SELECT 1 FROM ${TS_TABLE} WHERE nhap_vao_khoa = 1)
    BEGIN
      SET XACT_ABORT ON;
      BEGIN TRAN;
        SET IDENTITY_INSERT ${DT_TABLE} ON;
        INSERT INTO ${DT_TABLE} (${cot.join(", ")}) SELECT ${cot.join(", ")} FROM ${TS_TABLE} WHERE nhap_vao_khoa = 1;
        SET IDENTITY_INSERT ${DT_TABLE} OFF;
        DELETE FROM ${TS_TABLE} WHERE nhap_vao_khoa = 1;
        SELECT @@ROWCOUNT AS n;
      COMMIT;
    END
    IF IDENT_CURRENT('${DT_TABLE}') < ${DT_ID_BAT_DAU} DBCC CHECKIDENT ('${DT_TABLE}', RESEED, ${DT_ID_BAT_DAU - 1}) WITH NO_INFOMSGS;`);
  const daChuyen = r.recordset?.[0]?.n;
  if (daChuyen) console.log(`[tiepSinh] Chuyển ${daChuyen} hồ sơ nhập DS hàng loạt sang bảng ${DT_TABLE}`);
}

/** Bảng giá có thời gian áp dụng; lần đầu chuyển giá đang cài trong Cấu hình sang làm biểu giá đầu tiên */
async function taoBangGia(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${BANG_GIA_TABLE}')
    BEGIN
      CREATE TABLE ${BANG_GIA_TABLE} (
        id INT IDENTITY(1,1) PRIMARY KEY,
        tu_ngay DATE NOT NULL,
        den_ngay DATE NULL,
        ${GIA_COLS.map((k) => `${k} INT NULL`).join(", ")},
        ghi_chu NVARCHAR(500) NULL,
        nguoi_tao NVARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        nguoi_sua NVARCHAR(255) NULL,
        updated_at DATETIME NULL
      );
      CREATE INDEX IX_${BANG_GIA_TABLE}_tu_ngay ON ${BANG_GIA_TABLE}(tu_ngay);
    END
    IF COL_LENGTH('${BANG_GIA_TABLE}', 'loai') IS NULL
      ALTER TABLE ${BANG_GIA_TABLE} ADD loai VARCHAR(10) NOT NULL CONSTRAINT DF_${BANG_GIA_TABLE}_loai DEFAULT 'moto';
    -- chi tiết khoản thu theo hạng (JSON): { khoan: [...bật], hang: { gia_a1: { hoc_phi, phi_sk, phi_sh, phi_gplx, phi_khac } }, giam_tru_gplx }
    IF COL_LENGTH('${BANG_GIA_TABLE}', 'chi_tiet') IS NULL ALTER TABLE ${BANG_GIA_TABLE} ADD chi_tiet NVARCHAR(MAX) NULL;
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = '${LS_BANG_GIA_TABLE}')
    BEGIN
      CREATE TABLE ${LS_BANG_GIA_TABLE} (
        id INT IDENTITY(1,1) PRIMARY KEY,
        bang_gia_id INT NULL,
        loai VARCHAR(10) NOT NULL,
        hanh_dong VARCHAR(20) NOT NULL,
        noi_dung NVARCHAR(MAX) NULL,
        nguoi NVARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE()
      );
      CREATE INDEX IX_${LS_BANG_GIA_TABLE}_loai ON ${LS_BANG_GIA_TABLE}(loai, id);
    END
    -- Bảng giá riêng của CTV: cùng cấu trúc bảng giá chung, dau_moi = tên CTV (NULL = bảng giá chung)
    IF COL_LENGTH('${BANG_GIA_TABLE}', 'dau_moi') IS NULL ALTER TABLE ${BANG_GIA_TABLE} ADD dau_moi NVARCHAR(255) NULL;
    IF COL_LENGTH('${LS_BANG_GIA_TABLE}', 'dau_moi') IS NULL ALTER TABLE ${LS_BANG_GIA_TABLE} ADD dau_moi NVARCHAR(255) NULL;
    IF OBJECT_ID('tiep_sinh_gia_ctv') IS NOT NULL DROP TABLE tiep_sinh_gia_ctv;`);
  // Trước đây 1 bảng chung: giá ô tô đã nhập trong biểu giá mô tô -> tách thành biểu giá ô tô cùng thời gian
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM ${BANG_GIA_TABLE} WHERE loai = 'oto' AND dau_moi IS NULL)
    BEGIN
      INSERT INTO ${BANG_GIA_TABLE} (loai, tu_ngay, den_ngay, gia_b1, gia_b2, gia_c1, phi_kham_suc_khoe, ghi_chu, nguoi_tao)
      SELECT 'oto', tu_ngay, den_ngay, gia_b1, gia_b2, gia_c1, phi_kham_suc_khoe, ghi_chu, nguoi_tao FROM ${BANG_GIA_TABLE}
      WHERE loai = 'moto' AND (gia_b1 IS NOT NULL OR gia_b2 IS NOT NULL OR gia_c1 IS NOT NULL);
      UPDATE ${BANG_GIA_TABLE} SET gia_b1 = NULL, gia_b2 = NULL, gia_c1 = NULL WHERE loai = 'moto';
    END`);
  // Biểu giá kiểu cũ (chỉ học phí + phí khám) -> chuyển sang chi tiết khoản thu
  const cuChuaCt = (await pool.request().query(`SELECT * FROM ${BANG_GIA_TABLE} WHERE chi_tiet IS NULL`)).recordset;
  for (const b of cuChuaCt) {
    await pool.request().input("id", mssql.Int, b.id).input("ct", mssql.NVarChar(mssql.MAX), JSON.stringify(chiTietBangGia(b)))
      .query(`UPDATE ${BANG_GIA_TABLE} SET chi_tiet = @ct WHERE id = @id`);
  }
  const co = (await pool.request().query(`SELECT COUNT(*) AS n FROM ${BANG_GIA_TABLE}`)).recordset[0].n;
  if (co) return;
  const cu = Object.fromEntries((await pool.request().query(`SELECT khoa, gia_tri FROM ${CFG_TABLE}`)).recordset.map((x) => [x.khoa, x.gia_tri]));
  for (const [loai, cols] of Object.entries(GIA_THEO_LOAI)) {
    const gia = Object.fromEntries(cols.map((k) => [k, soTien(cu[k])]));
    if (!cols.filter((k) => k !== "phi_kham_suc_khoe").some((k) => gia[k] !== null)) continue;
    // áp dụng từ ngày hồ sơ cũ nhất -> mọi hồ sơ đang có vẫn tính đúng giá cũ
    const req = pool.request().input("loai", mssql.VarChar(10), loai);
    cols.forEach((k) => req.input(k, mssql.Int, gia[k]));
    await req.query(`
      DECLARE @tu DATE = ISNULL((SELECT MIN(CAST(COALESCE(thoi_gian_khai, created_at) AS DATE)) FROM ${TABLE}), CAST(GETDATE() AS DATE));
      INSERT INTO ${BANG_GIA_TABLE} (loai, tu_ngay, ${cols.join(", ")}, ghi_chu, nguoi_tao)
      VALUES (@loai, @tu, ${cols.map((k) => `@${k}`).join(", ")}, N'Chuyển từ bảng giá trong Cấu hình tiếp sinh', N'Hệ thống');`);
  }
  for (const b of (await pool.request().query(`SELECT * FROM ${BANG_GIA_TABLE} WHERE chi_tiet IS NULL`)).recordset) {
    await pool.request().input("id", mssql.Int, b.id).input("ct", mssql.NVarChar(mssql.MAX), JSON.stringify(chiTietBangGia(b)))
      .query(`UPDATE ${BANG_GIA_TABLE} SET chi_tiet = @ct WHERE id = @id`);
  }
  console.log("[tiepSinh] Tạo biểu giá đầu tiên từ Cấu hình");
}

/**
 * Mã hồ sơ: TS- + yyMMddHHmmss theo thời gian khai (vd TS-261127143805). Trùng giây -> lùi sang giây kế tiếp còn trống.
 * Hồ sơ mã kiểu cũ (yyMMddXXXX, TSyyMMddHHmmss) được đổi sang mã mới, mã cũ lưu ở ma_ho_so_cu.
 */
async function doiMaHoSoCu(pool) {
  const cu = await pool.request().query(`
    SELECT id, ma_ho_so, CONVERT(varchar(19), COALESCE(thoi_gian_khai, created_at), 120) AS tg
    FROM ${TS_TABLE} WHERE ma_ho_so IS NULL OR (ma_ho_so NOT LIKE 'TS-%' AND ma_ho_so NOT LIKE 'TSO-%') ORDER BY COALESCE(thoi_gian_khai, created_at), id`);
  if (!cu.recordset.length) return;
  const daCo = new Set((await pool.request().query(`SELECT ma_ho_so FROM ${TS_TABLE} WHERE ma_ho_so LIKE 'TS-%'`)).recordset.map((x) => x.ma_ho_so));
  for (const hs of cu.recordset) {
    const t = new Date(`${hs.tg.replace(" ", "T")}Z`); // coi như UTC để cộng giây, định dạng lại y nguyên
    let ma;
    for (;;) {
      const s = t.toISOString();
      ma = `TS-${s.slice(2, 4)}${s.slice(5, 7)}${s.slice(8, 10)}${s.slice(11, 13)}${s.slice(14, 16)}${s.slice(17, 19)}`;
      if (!daCo.has(ma)) break;
      t.setUTCSeconds(t.getUTCSeconds() + 1);
    }
    daCo.add(ma);
    await pool.request().input("id", mssql.Int, hs.id).input("ma", mssql.VarChar(30), ma).input("cu", mssql.VarChar(30), hs.ma_ho_so)
      .query(`UPDATE ${TS_TABLE} SET ma_ho_so = @ma, ma_ho_so_cu = ISNULL(ma_ho_so_cu, @cu) WHERE id = @id`);
  }
  console.log(`[tiepSinh] đổi ${cu.recordset.length} mã hồ sơ sang định dạng TS-yyMMddHHmmss`);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// ─── Chuẩn hoá dữ liệu ─────────────────────────────────────
const pad = (n) => String(n).padStart(2, "0");

function todayStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "dd/mm/yyyy", "ddmmyyyy", "yyyy-mm-dd" -> "yyyy-mm-dd" | null */
function toIsoDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{2})(\d{2})(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  const dmy = Parser.parseStringDate(s);
  m = String(dmy).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  // Chỉ có năm sinh
  m = s.match(/^(\d{4})$/);
  if (m) return null;
  return null;
}

/** Dấu thời gian Google Form "10/11/2025 9:15:32" -> "2025-11-10 09:15:32" */
function toSqlDateTime(value) {
  if (!value) return null;
  const s = String(value).trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    let [, d, mo, y, h = "0", mi = "0", se = "0"] = m;
    if (Number(mo) > 12 && Number(d) <= 12) [d, mo] = [mo, d];
    return `${y}-${pad(mo)}-${pad(d)} ${pad(h)}:${pad(mi)}:${pad(se)}`;
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const [, y, mo, d, h = "0", mi = "0", se = "0"] = m;
    return `${y}-${pad(mo)}-${pad(d)} ${pad(h)}:${pad(mi)}:${pad(se)}`;
  }
  return null;
}

function normalizeGioiTinh(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return null;
  if (s === "nữ" || s === "nu" || s === "f" || s === "female") return "Nữ";
  if (s === "nam" || s === "m" || s === "male") return "Nam";
  return String(v).trim();
}

function normalizeHang(v) {
  const raw = String(v || "").trim();
  const fromForm = raw.match(/^hạng\s*(A1|A2|A|B1|B2|B|C1|C)\b/i);
  if (fromForm) return fromForm[1].toUpperCase();
  const s = raw.toUpperCase().replace(/\s+/g, "");
  if (!s) return null;
  const m = s.match(/A1|A2|A|B1|B2|B|C1|C/);
  return m ? m[0] : s.slice(0, 10);
}

const khoaHocMacDinh = (hang) => (["B", "B1", "B2", "C", "C1"].includes(String(hang || "").toUpperCase()) ? "Đào tạo lái xe ô tô" : "Đào tạo lái xe mô tô");

function cleanPayload(data = {}) {
  const out = {};
  for (const key of Object.keys(EDITABLE)) {
    if (data[key] === undefined) continue;
    let v = data[key];
    v = v === null ? null : String(v).trim();
    if (v === "") v = null;
    if (key === "cccd" && v) v = normalizeCccd(v).replace(/\s+/g, "");
    if (key === "gioi_tinh") v = normalizeGioiTinh(v);
    if (key === "hang") v = normalizeHang(v);
    if (key === "noi_cap" && v && /^cục cảnh sát$/i.test(v)) v = "Cục Cảnh sát QLHC về TTXH";
    if (key === "loai_dau_moi" && v && !["LK", "TT", "CBNV"].includes(v.toUpperCase())) v = null;
    if (key === "loai_dau_moi" && v) v = v.toUpperCase();
    if (key === "ma_tinh_tien" && v) v = v.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 30) || null;
    if (key === "dau_moi_gv_id") v = Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;
    if (key === "tong_thu" && v !== null) {
      const n = Number(String(v).replace(/[^\d]/g, ""));
      v = String(v).replace(/[^\d]/g, "") ? n : null;
    }
    out[key] = v;
  }
  // Hạng suy ra từ loại hình học (Google Form)
  if (out.loai_hinh && data.hang === undefined) out.hang = normalizeHang(out.loai_hinh);
  for (const key of DATE_FIELDS) {
    if (data[key] === undefined) continue;
    out[key] = data[key] ? toIsoDate(data[key]) : null;
  }
  // Form không hỏi giới tính -> suy ra từ CCCD (chữ số thứ 4: chẵn = Nam, lẻ = Nữ)
  if (!out.gioi_tinh) {
    const g = gioiTinhTuCccd(out.cccd);
    if (g) out.gioi_tinh = g;
  }
  return out;
}

function gioiTinhTuCccd(cccd) {
  const s = String(cccd || "");
  if (!/^\d{12}$/.test(s)) return null;
  return Number(s[3]) % 2 === 0 ? "Nam" : "Nữ";
}

function withThieuTruong(row) {
  if (!row) return row;
  const thieu = REQUIRED_FIELDS.filter(([k]) => {
    const v = row[k];
    if (k === "co_anh") return !v;
    if (k === "cccd") return !v || !/^\d{12}$/.test(String(v));
    return v === null || v === undefined || String(v).trim() === "";
  }).map(([, label]) => label);
  return { ...row, thieu_truong: thieu, canh_bao: canhBao(row) };
}

/** Cảnh báo không chặn duyệt: chưa đủ 18 tuổi, SĐT sai số chữ số */
function canhBao(row) {
  const out = [];
  if (row.ngay_sinh) {
    const [y, m, d] = String(row.ngay_sinh).slice(0, 10).split("-").map(Number);
    const now = new Date();
    let tuoi = now.getFullYear() - y;
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) tuoi -= 1;
    if (y && tuoi < 18) out.push(`Chưa đủ 18 tuổi (${tuoi} tuổi)`);
  }
  // "0" = HV không để lại SĐT -> không cảnh báo
  if (row.dien_thoai && !/^0+$/.test(String(row.dien_thoai).trim())) {
    let so = String(row.dien_thoai).replace(/[^\d]/g, "");
    if (so.startsWith("84") && so.length === 11) so = `0${so.slice(2)}`;
    if (so.length !== 10 || !so.startsWith("0")) out.push(`SĐT ${row.dien_thoai} không đúng (cần 10 số)`);
  }
  return out;
}

/** Mọi vấn đề của hồ sơ (thiếu + cảnh báo) — dùng khi duyệt có điều kiện */
function vanDeHoSo(row) {
  const so = String(row.cccd || "").replace(/\s+/g, "");
  return [
    ...(row.thieu_truong || []).map((t) =>
      t === "Số CCCD" && so ? `Số CCCD ${so} không đúng (${so.length} số, cần 12 số)` : `Thiếu ${t}`),
    ...(row.canh_bao || []),
  ];
}

/** Hồ sơ duyệt có điều kiện đã bổ sung đủ -> bỏ khỏi mục "Cần bổ sung" */
async function kiemTraDaBoSung(pool, id, nguoi) {
  const row = await getById(id);
  if (!row?.can_bo_sung_sau) return;
  const conLai = vanDeHoSo(row);
  if (conLai.length) {
    // còn thiếu: cập nhật lại nội dung cần bổ sung (chỉ những mục còn lại)
    await pool.request().input("id", mssql.Int, Number(id)).input("ly_do", mssql.NVarChar(500), conLai.join("; ").slice(0, 500))
      .query(`UPDATE ${TABLE} SET ly_do_bo_sung = @ly_do WHERE id = @id`);
    return;
  }
  await pool.request().input("id", mssql.Int, Number(id))
    .query(`UPDATE ${TABLE} SET can_bo_sung_sau = 0, ly_do_bo_sung = NULL, updated_at = GETDATE() WHERE id = @id`);
  await addLog(pool, id, "mo_lai", "Đã bổ sung đủ thông tin", nguoi);
}

const selectCols = (bang = TABLE) => `
  id, ma_ho_so, so_thu_tu, ho_ten,
  CONVERT(varchar(10), ngay_sinh, 23) AS ngay_sinh,
  gioi_tinh, cccd, cmnd_cu,
  CONVERT(varchar(10), ngay_cap_cccd, 23) AS ngay_cap_cccd,
  noi_cap, dien_thoai, email, dia_chi, noi_o_hien_tai, quoc_tich,
  hang, khoa_hoc, dia_diem_hoc, dau_moi, ghi_chu, nguon, nguon_ref,
  loai_hinh, kham_suc_khoe, tong_thu, tien_duoc_chuyen, ly_do_bo_hoc, da_vao_khoa, lop_id, cho_kt_chuyen_hang, loai_dau_moi, dau_moi_khai, ma_tinh_tien,
  ctv, dau_moi_gv_id, CONVERT(varchar(19), kham_nhan_phieu_at, 120) AS kham_nhan_phieu_at,
  CONVERT(varchar(19), bo_hoc_at, 120) AS bo_hoc_at,
  gplx_hang, gplx_so, CONVERT(varchar(10), gplx_ngay_cap, 23) AS gplx_ngay_cap, can_bo_sung_sau,
  CONVERT(varchar(10), ngay_kham, 23) AS ngay_kham,
  CAST(CASE WHEN anh_chan_dung IS NULL OR anh_chan_dung = '' THEN 0 ELSE 1 END AS BIT) AS co_anh,
  da_doi_chieu_cccd, trang_thai, ly_do_bo_sung, nguoi_tiep_nhan, nguoi_duyet,
  CONVERT(varchar(19), thoi_gian_khai, 120) AS thoi_gian_khai,
  CONVERT(varchar(19), duyet_at, 120) AS duyet_at,
  CONVERT(varchar(19), in_at, 120) AS in_at,
  so_lan_in,
  CONVERT(varchar(19), created_at, 120) AS created_at,
  CONVERT(varchar(19), updated_at, 120) AS updated_at,
  CONVERT(varchar(19), nop_kt_at, 120) AS nop_kt_at,
  CONVERT(varchar(19), kt_duyet_at, 120) AS kt_duyet_at, kt_nguoi_duyet, nop_kt_so_tien, bo_hoc_chuyen_den,
  CONVERT(varchar(19), khai_giang_at, 120) AS khai_giang_at,
  chiet_khau, chiet_khau_phong, chiet_khau_nguoi, CONVERT(varchar(19), chiet_khau_at, 120) AS chiet_khau_at,
  -- hồ sơ khác cùng số CCCD (cảnh báo trùng)
  (SELECT COUNT(*) FROM ${bang} x WITH (NOLOCK) WHERE x.cccd = hs.cccd AND x.id <> hs.id AND hs.cccd <> '') AS so_trung_cccd,
  (SELECT TOP 1 x.ma_ho_so FROM ${bang} x WITH (NOLOCK) WHERE x.cccd = hs.cccd AND x.id <> hs.id AND hs.cccd <> '' ORDER BY x.id DESC) AS trung_cccd_ma`;

async function addLog(pool, hoSoId, hanhDong, noiDung, nguoi) {
  await pool
    .request()
    .input("id", mssql.Int, hoSoId)
    .input("hd", mssql.VarChar(30), hanhDong)
    .input("nd", mssql.NVarChar(1000), noiDung ? String(noiDung).slice(0, 1000) : null)
    .input("ng", mssql.NVarChar(255), nguoi || null)
    .query(`INSERT INTO ${LOG_TABLE}(ho_so_id, hanh_dong, noi_dung, nguoi) VALUES (@id, @hd, @nd, @ng)`)
    .catch((err) => console.error("[tiepSinh] log:", err.message));
}

/**
 * Cột "KT" / "Khoá" của danh sách tiếp sinh:
 *  - kt_xong: kế toán đã thu đủ học phí (đã duyệt thu / có phiếu thu, không còn nợ)
 *  - vao_khoa: đã được xếp vào khoá (lớp) bên Đào tạo
 */
async function ganKtKhoa(pool, rows) {
  const ds = (rows || []).filter(Boolean);
  if (!ds.length) return rows;
  const ids = ds.map((x) => Number(x.id)).filter(Number.isInteger);
  const r = await pool.request().query(`
    IF OBJECT_ID('phieu_thu_tiep_sinh') IS NOT NULL
      SELECT ho_so_id, SUM(so_tien) AS da_thu FROM phieu_thu_tiep_sinh WITH (NOLOCK) WHERE ho_so_id IN (${ids.join(",")}) GROUP BY ho_so_id
    ELSE SELECT CAST(NULL AS INT) AS ho_so_id, CAST(0 AS INT) AS da_thu WHERE 1 = 0`).catch(() => ({ recordset: [] }));
  const daThu = new Map(r.recordset.map((x) => [x.ho_so_id, Number(x.da_thu) || 0]));
  for (const x of ds) {
    const thu = daThu.get(x.id) || 0;
    const phaiThu = x.nop_kt_so_tien === null || x.nop_kt_so_tien === undefined ? null : Number(x.nop_kt_so_tien);
    x.kt_da_thu = thu;
    x.kt_xong = x.trang_thai !== TRANG_THAI.BO_HOC && (thu > 0 || !!x.kt_duyet_at) && (phaiThu === null || thu >= phaiThu);
    x.vao_khoa = !!x.lop_id || !!x.khai_giang_at;
  }
  return rows;
}

/** Thời điểm kế toán thu: lúc duyệt thu theo đợt, hoặc phiếu thu gần nhất (kế toán tự thu) */
async function layThoiGianThu(pool, hs) {
  if (hs.kt_duyet_at) return hs.kt_duyet_at;
  const r = await pool.request().input("id", mssql.Int, hs.id).query(`
    IF OBJECT_ID('phieu_thu_tiep_sinh') IS NOT NULL
      SELECT CONVERT(varchar(19), MAX(created_at), 120) AS t FROM phieu_thu_tiep_sinh WITH (NOLOCK) WHERE ho_so_id = @id
    ELSE SELECT CAST(NULL AS varchar(19)) AS t`);
  return r.recordset[0]?.t || null;
}

// Kế toán đã thu -> khoá các trường ảnh hưởng học phí / đối soát
const KHOA_KHI_THU = {
  cccd: "CCCD", loai_hinh: "Hạng đăng ký", kham_suc_khoe: "Khám sức khoẻ", ngay_kham: "Ngày khám",
  gplx_hang: "GPLX ô tô", gplx_so: "Số GPLX", gplx_ngay_cap: "Ngày cấp GPLX", dau_moi: "Đầu mối tuyển sinh", dau_moi_gv_id: "Đầu mối tuyển sinh", loai_dau_moi: "Loại hình đầu mối", ma_tinh_tien: "Mã tính tiền",
};
/** Chuẩn hoá giá trị để so sánh (ngày -> YYYY-MM-DD, null/"" như nhau) */
function giaTriSoSanh(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : ngayIso(v);
  return String(v ?? "").trim().slice(0, 255);
}
function ngayIso(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** Các trường thực sự đổi so với hồ sơ hiện tại */
function truongThayDoi(current, data) {
  return Object.keys(data).filter((k) => giaTriSoSanh(data[k]) !== giaTriSoSanh(current?.[k]));
}
/**
 * Kế toán đã thu: các trường tính tiền bị khoá. Form gửi lại cả các trường này (tự tính lại đầu mối,
 * ngày khám...) nên KHÔNG báo lỗi mà bỏ qua chúng, giữ nguyên giá trị cũ — các trường khác vẫn lưu bình thường.
 */
function chanSuaKhiDaThu(current, data) {
  if (!current?.kt_thu_at) return;
  for (const k of Object.keys(KHOA_KHI_THU)) delete data[k];
}

/** Học viên đã vào lớp đã khai giảng -> dữ liệu hồ sơ bị khoá (kế toán duyệt thu KHÔNG khoá nữa) */
function chanKhoaKeToan(hs) {
  if (hs?.khai_giang_at) {
    throw httpError(423, `Hồ sơ ${hs.ma_ho_so} đã vào khoá học (đã khai giảng) — dữ liệu đã khoá, không thể chỉnh sửa`);
  }
}

// ─── Đọc dữ liệu ─────────────────────────────────────
async function getById(id, { withAnh = false } = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .query(`SELECT ${selectCols()}${withAnh ? ", anh_chan_dung" : ""} FROM ${TABLE} hs WHERE id = @id`);
  const row = r.recordset[0] || null;
  if (row && withAnh) row.anh_chan_dung = await docAnh(row.anh_chan_dung);
  if (row) row.kt_thu_at = await layThoiGianThu(pool, row);
  if (row) await ganKtKhoa(pool, [row]);
  return withThieuTruong(row);
}

async function getDetail(id) {
  const row = await getById(id, { withAnh: true });
  if (!row) throw httpError(404, "Không tìm thấy hồ sơ");
  const pool = await connectSQL();
  const logs = await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .query(`SELECT l.id, l.hanh_dong, l.noi_dung, l.nguoi, l.so_tien, l.doi_tac_id,
                   d.ma_ho_so AS doi_tac_ma, d.ho_ten AS doi_tac_ten,
                   CONVERT(varchar(19), l.created_at, 120) AS created_at
            FROM ${LOG_TABLE} l LEFT JOIN ${TABLE} d ON d.id = l.doi_tac_id
            WHERE l.ho_so_id = @id ORDER BY l.id DESC`);
  const vaoKhoa = await timKhoaDaVao(pool, row.cccd);
  // Hồ sơ khác cùng CCCD (đăng ký trùng) -> để FE cảnh báo, cho đi tới bản kia / xoá bản này
  const trung = row.so_trung_cccd > 0
    ? (await pool.request().input("id", mssql.Int, row.id).input("cccd", mssql.VarChar(20), row.cccd).query(`
        SELECT TOP 10 id, ma_ho_so, ho_ten, trang_thai, hang, loai_hinh, khoa_hoc,
          CONVERT(varchar(19), COALESCE(thoi_gian_khai, created_at), 120) AS thoi_gian_khai,
          CONVERT(varchar(19), kt_duyet_at, 120) AS kt_duyet_at,
          CAST(CASE WHEN id < @id THEN 1 ELSE 0 END AS BIT) AS la_ban_cu
        FROM ${TABLE} WITH (NOLOCK) WHERE cccd = @cccd AND id <> @id
        ORDER BY CASE WHEN id < @id THEN 0 ELSE 1 END, id DESC`)).recordset
    : [];
  // Đã được xếp vào khoá (lớp) bên Đào tạo -> hiện "Đã vào khoá học" ở Tiếp sinh
  const lop = row.lop_id
    ? (await pool.request().input("lop", mssql.Int, row.lop_id).input("id", mssql.Int, row.id).query(`
        IF OBJECT_ID('lop_hoc_du_kien') IS NOT NULL
          SELECT l.id, l.hang, l.khoa, l.trang_thai, CONVERT(varchar(10), l.ngay_khai_giang, 23) AS ngay_khai_giang,
            CONVERT(varchar(19), l.khai_giang_at, 120) AS khai_giang_at,
            (SELECT CONVERT(varchar(19), xep_lop_at, 120) FROM ${TABLE} WHERE id = @id) AS xep_lop_at
          FROM lop_hoc_du_kien l WITH (NOLOCK) WHERE l.id = @lop`).catch(() => ({ recordset: [] }))).recordset?.[0] || null
    : null;
  return { ...row, lich_su: logs.recordset, khoa_da_vao: vaoKhoa, lop_vao_khoa: lop, ho_so_trung: trung };
}


// Nhóm hạng hiển thị ở Tổng quan: A (gồm A.02), A1, B1 (B số tự động), B2 (B số sàn), C1
const NHOM_HANG_SQL = `(CASE UPPER(ISNULL(hang, ''))
  WHEN 'A' THEN 'A' WHEN 'B1' THEN 'B1' WHEN 'B' THEN 'B2' WHEN 'B2' THEN 'B2' WHEN 'C' THEN 'C1' WHEN 'C1' THEN 'C1' ELSE 'A1' END)`;
const NHOM_HANG = ["A", "A1", "B1", "B2", "C1"];
// Số CCCD có từ 2 hồ sơ trở lên
const CCCD_TRUNG_SQL = `SELECT cccd FROM ${TS_TABLE} WITH (NOLOCK) WHERE ISNULL(cccd, '') <> '' GROUP BY cccd HAVING COUNT(*) > 1`;

// ─── Lọc theo luồng Tiếp sinh: mô tô (A1, A, A.02 — kể cả chưa chọn hạng) / ô tô (B, B1, B2, C, C1) ───
const HANG_OTO_SQL = "('B','B1','B2','C','C1')";
/** Điều kiện SQL theo loai (moto | oto) trên cột hạng; loai khác -> null (không lọc) */
function locLoaiTs(loai, col = "hang") {
  if (loai === "oto") return `UPPER(ISNULL(${col}, '')) IN ${HANG_OTO_SQL}`;
  if (loai === "moto") return `UPPER(ISNULL(${col}, '')) NOT IN ${HANG_OTO_SQL}`;
  return null;
}
/** Bảng hồ sơ đã xoá chỉ lưu loại hình -> nhận ô tô theo "Hạng B..." / "Hạng C..." */
function locLoaiXoa(loai) {
  const oto = "(ISNULL(loai_hinh, '') LIKE N'Hạng B%' OR ISNULL(loai_hinh, '') LIKE N'Hạng C%')";
  if (loai === "oto") return oto;
  if (loai === "moto") return `NOT ${oto}`;
  return null;
}

async function list(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const req = pool.request();
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 20));
  const where = [];

  if (query.tu_ngay) {
    req.input("tu", mssql.VarChar(10), toIsoDate(query.tu_ngay));
    where.push("thoi_gian_khai >= CONVERT(date, @tu, 23)");
  }
  if (query.den_ngay) {
    req.input("den", mssql.VarChar(10), toIsoDate(query.den_ngay));
    where.push("thoi_gian_khai < DATEADD(day, 1, CONVERT(date, @den, 23))");
  }
  if (query.trang_thai) {
    req.input("tt", mssql.VarChar(20), String(query.trang_thai));
    if (query.trang_thai === "duyet") {
      // nhóm "Duyệt" = đã duyệt + đã in (hồ sơ duyệt có điều kiện nằm ở "Bổ sung")
      where.push("trang_thai IN ('da_duyet', 'da_in') AND can_bo_sung_sau = 0");
    } else {
      where.push(query.trang_thai === TRANG_THAI.CAN_BO_SUNG ? "(trang_thai = @tt OR can_bo_sung_sau = 1)" : "trang_thai = @tt");
    }
  }
  if (query.hang) {
    req.input("hang", mssql.NVarChar(10), String(query.hang));
    where.push("hang = @hang");
  }
  if (locLoaiTs(query.loai)) where.push(locLoaiTs(query.loai));
  if (NHOM_HANG.includes(query.nhom_hang)) {
    req.input("nhom", mssql.VarChar(5), query.nhom_hang);
    where.push(`${NHOM_HANG_SQL} = @nhom`);
  }
  // Cảnh báo ở Tổng quan: chờ duyệt quá 24 giờ / hồ sơ chưa xử lý trùng CCCD
  if (query.qua_24h) where.push("trang_thai = 'cho_duyet' AND thoi_gian_khai < DATEADD(hour, -24, GETDATE())");
  if (query.trung_cccd) {
    where.push(`trang_thai IN ('cho_duyet', 'can_bo_sung') AND cccd IN (${CCCD_TRUNG_SQL})`);
  }
  if (query.nguon) {
    req.input("nguon", mssql.VarChar(20), String(query.nguon));
    where.push("nguon = @nguon");
  }
  if (query.dau_moi && String(query.dau_moi).trim()) {
    req.input("dm", mssql.NVarChar(255), String(query.dau_moi).trim());
    where.push("dau_moi = @dm");
  }
  if (query.search && String(query.search).trim()) {
    req.input("q", mssql.NVarChar(255), `%${String(query.search).trim()}%`);
    where.push("(ho_ten LIKE @q OR cccd LIKE @q OR ma_ho_so LIKE @q OR ma_ho_so_cu LIKE @q OR dien_thoai LIKE @q)");
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  req.input("offset", mssql.Int, (page - 1) * limit).input("limit", mssql.Int, limit);

  const r = await req.query(`
    SELECT COUNT(*) AS total FROM ${TS_TABLE} WITH (NOLOCK) ${whereSql};
    SELECT ${selectCols(TS_TABLE)} FROM ${TS_TABLE} hs WITH (NOLOCK) ${whereSql}
    ORDER BY thoi_gian_khai DESC, id DESC
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;
  `);
  const total = r.recordsets[0][0]?.total || 0;
  await ganKtKhoa(pool, r.recordsets[1]);
  return {
    data: r.recordsets[1].map(withThieuTruong),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

/** Badge menu "Tiếp nhận Mô-tô / Ô-tô": số hồ sơ đang chờ duyệt theo luồng (khớp thẻ "Đang chờ duyệt") */
async function demCanXuLy() {
  await ensureTables();
  const pool = await connectSQL();
  const oto = locLoaiTs("oto");
  const r = await pool.request().query(`
    SELECT
      SUM(CASE WHEN ${oto} THEN 0 ELSE 1 END) AS moto,
      SUM(CASE WHEN ${oto} THEN 1 ELSE 0 END) AS oto
    FROM ${TS_TABLE} WITH (NOLOCK)
    WHERE trang_thai = 'cho_duyet'`);
  const x = r.recordset[0] || {};
  return { moto: x.moto || 0, oto: x.oto || 0 };
}

async function thongKe(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const ngay = toIsoDate(query.ngay) || todayStr();
  const soNgay = Math.min(90, Math.max(1, parseInt(query.so_ngay, 10) || 7));
  // kỳ của các thẻ số liệu (1 / 7 / 14 / 30 ngày, tính đến hết hôm nay)
  const ky = Math.min(90, Math.max(1, parseInt(query.ky, 10) || 1));
  // Luồng mô tô / ô tô: chỉ tính hồ sơ của luồng đó
  const fl = locLoaiTs(query.loai);
  const T = fl ? `(SELECT * FROM ${TS_TABLE} WITH (NOLOCK) WHERE ${fl}) ts_` : `${TS_TABLE} WITH (NOLOCK)`;
  const flx = locLoaiXoa(query.loai);
  const X = flx ? `(SELECT * FROM ${XOA_TABLE} WITH (NOLOCK) WHERE ${flx}) x_` : `${XOA_TABLE} WITH (NOLOCK)`;

  const r = await pool
    .request()
    .input("ngay", mssql.VarChar(10), ngay)
    .input("so_ngay", mssql.Int, soNgay)
    .input("ky", mssql.Int, ky)
    .query(`
      DECLARE @d DATE = CONVERT(date, @ngay, 23);
      DECLARE @d1 DATE = DATEADD(day, 1, @d);
      DECLARE @y DATE = DATEADD(day, -1, @d);
      DECLARE @from DATE = DATEADD(day, 1 - @so_ngay, @d);
      DECLARE @k0 DATE = DATEADD(day, 1 - @ky, @d);   -- đầu kỳ
      DECLARE @p0 DATE = DATEADD(day, -@ky, @k0);     -- đầu kỳ trước

      -- 0: thẻ thống kê
      SELECT
        SUM(CASE WHEN thoi_gian_khai >= @d AND thoi_gian_khai < @d1 THEN 1 ELSE 0 END) AS hom_nay,
        SUM(CASE WHEN thoi_gian_khai >= @y AND thoi_gian_khai < @d THEN 1 ELSE 0 END) AS hom_qua,
        SUM(CASE WHEN trang_thai = 'cho_duyet' THEN 1 ELSE 0 END) AS cho_duyet,
        SUM(CASE WHEN trang_thai = 'cho_duyet' AND thoi_gian_khai >= @d AND thoi_gian_khai < @d1 THEN 1 ELSE 0 END) AS cho_duyet_moi,
        SUM(CASE WHEN trang_thai = 'can_bo_sung' OR can_bo_sung_sau = 1 THEN 1 ELSE 0 END) AS can_bo_sung,
        SUM(CASE WHEN (trang_thai = 'can_bo_sung' OR can_bo_sung_sau = 1) AND thoi_gian_khai >= @d AND thoi_gian_khai < @d1 THEN 1 ELSE 0 END) AS can_bo_sung_moi,
        SUM(CASE WHEN duyet_at >= @d AND duyet_at < @d1 THEN 1 ELSE 0 END) AS da_duyet,
        SUM(CASE WHEN duyet_at >= @y AND duyet_at < @d THEN 1 ELSE 0 END) AS da_duyet_hom_qua,
        SUM(CASE WHEN in_at >= @d AND in_at < @d1 THEN 1 ELSE 0 END) AS da_in,
        SUM(CASE WHEN in_at >= @y AND in_at < @d THEN 1 ELSE 0 END) AS da_in_hom_qua,
        COUNT(*) AS tong,
        SUM(CASE WHEN trang_thai IN ('da_duyet','da_in') THEN 1 ELSE 0 END) AS tong_da_xu_ly,
        -- theo kỳ
        SUM(CASE WHEN thoi_gian_khai >= @k0 AND thoi_gian_khai < @d1 THEN 1 ELSE 0 END) AS ky_moi,
        SUM(CASE WHEN thoi_gian_khai >= @p0 AND thoi_gian_khai < @k0 THEN 1 ELSE 0 END) AS ky_moi_truoc,
        SUM(CASE WHEN trang_thai = 'cho_duyet' AND thoi_gian_khai >= @k0 AND thoi_gian_khai < @d1 THEN 1 ELSE 0 END) AS ky_cho_duyet_moi,
        SUM(CASE WHEN (trang_thai = 'can_bo_sung' OR can_bo_sung_sau = 1) AND thoi_gian_khai >= @k0 AND thoi_gian_khai < @d1 THEN 1 ELSE 0 END) AS ky_can_bo_sung_moi,
        SUM(CASE WHEN duyet_at >= @k0 AND duyet_at < @d1 THEN 1 ELSE 0 END) AS ky_da_duyet,
        SUM(CASE WHEN duyet_at >= @p0 AND duyet_at < @k0 THEN 1 ELSE 0 END) AS ky_da_duyet_truoc,
        (SELECT COUNT(*) FROM ${X} WHERE xoa_at >= @k0 AND xoa_at < @d1) AS ky_da_xoa,
        (SELECT COUNT(*) FROM ${X}) AS tong_da_xoa,
        SUM(CASE WHEN trang_thai = 'cho_duyet' AND thoi_gian_khai < DATEADD(hour, -24, GETDATE()) THEN 1 ELSE 0 END) AS qua_24h,
        (SELECT COUNT(*) FROM ${T} WHERE trang_thai IN ('cho_duyet', 'can_bo_sung') AND cccd IN (${CCCD_TRUNG_SQL})) AS trung_cccd,
        (SELECT COUNT(*) FROM ${X} WHERE xoa_at >= @p0 AND xoa_at < @k0) AS ky_da_xoa_truoc
      FROM ${T};

      -- 1: biểu đồ theo ngày
      ;WITH days AS (
        SELECT @from AS ngay
        UNION ALL SELECT DATEADD(day, 1, ngay) FROM days WHERE ngay < @d
      )
      SELECT CONVERT(varchar(10), days.ngay, 23) AS ngay,
        (SELECT COUNT(*) FROM ${T} WHERE CAST(thoi_gian_khai AS DATE) = days.ngay) AS tong,
        (SELECT COUNT(*) FROM ${T} WHERE CAST(thoi_gian_khai AS DATE) = days.ngay AND ${locLoaiTs("moto")}) AS moto,
        (SELECT COUNT(*) FROM ${T} WHERE CAST(thoi_gian_khai AS DATE) = days.ngay AND ${locLoaiTs("oto")}) AS oto,
        (SELECT COUNT(*) FROM ${T} WHERE CAST(duyet_at AS DATE) = days.ngay) AS da_xu_ly,
        (SELECT COUNT(*) FROM ${X} WHERE CAST(xoa_at AS DATE) = days.ngay) AS da_xoa
      FROM days OPTION (MAXRECURSION 100);

      -- 2: tỷ lệ xử lý hồ sơ khai trong kỳ (cùng kỳ với các thẻ), theo trạng thái HIỂN THỊ:
      --    đã duyệt gồm cả đã in; duyệt có điều kiện (can_bo_sung_sau) tính là cần bổ sung
      SELECT
        SUM(CASE WHEN trang_thai IN ('da_duyet','da_in') AND ISNULL(can_bo_sung_sau, 0) = 0 THEN 1 ELSE 0 END) AS da_duyet,
        SUM(CASE WHEN trang_thai = 'can_bo_sung' OR (trang_thai IN ('da_duyet','da_in') AND can_bo_sung_sau = 1) THEN 1 ELSE 0 END) AS can_bo_sung,
        SUM(CASE WHEN trang_thai = 'cho_duyet' THEN 1 ELSE 0 END) AS cho_duyet,
        SUM(CASE WHEN trang_thai NOT IN ('da_duyet','da_in','can_bo_sung','cho_duyet') THEN 1 ELSE 0 END) AS khac
      FROM ${T}
      WHERE thoi_gian_khai >= @k0 AND thoi_gian_khai < @d1;

      -- 3: hàng đợi chờ duyệt (theo thời gian nộp)
      -- (tối đa 30 hồ sơ đang hiện + 30 hồ sơ đã ẩn)
      SELECT id, ma_ho_so, so_thu_tu, ho_ten, gioi_tinh, hang, nguon, dau_moi, an_hang_doi, thoi_gian_khai, cho_giay FROM (
        SELECT id, ma_ho_so, so_thu_tu, ho_ten, gioi_tinh, hang, nguon, dau_moi, an_hang_doi,
          CONVERT(varchar(19), thoi_gian_khai, 120) AS thoi_gian_khai,
          DATEDIFF(second, thoi_gian_khai, GETDATE()) AS cho_giay,
          ROW_NUMBER() OVER (PARTITION BY an_hang_doi ORDER BY thoi_gian_khai ASC, id ASC) AS rn
        FROM ${T}
        WHERE trang_thai = 'cho_duyet'
      ) q WHERE rn <= 30
      ORDER BY an_hang_doi ASC, thoi_gian_khai ASC, id ASC;
    
      -- 4: số hồ sơ theo nhóm hạng (tổng + mới trong kỳ + mới kỳ trước)
      SELECT ${NHOM_HANG_SQL} AS nhom, COUNT(*) AS tong,
        SUM(CASE WHEN thoi_gian_khai >= @k0 AND thoi_gian_khai < @d1 THEN 1 ELSE 0 END) AS moi,
        SUM(CASE WHEN thoi_gian_khai >= @p0 AND thoi_gian_khai < @k0 THEN 1 ELSE 0 END) AS moi_truoc
      FROM ${T}
      GROUP BY ${NHOM_HANG_SQL};
    `);

  const the = r.recordsets[0][0] || {};
  const tyLe = r.recordsets[2][0] || {};
  return {
    ngay,
    ky,
    the: Object.fromEntries(Object.entries(the).map(([k, v]) => [k, Number(v) || 0])),
    bieu_do: r.recordsets[1],
    ty_le: {
      cho_duyet: tyLe.cho_duyet || 0,
      can_bo_sung: tyLe.can_bo_sung || 0,
      da_duyet: tyLe.da_duyet || 0,
      khac: tyLe.khac || 0,
    },
    hang_doi: r.recordsets[3].filter((x) => !x.an_hang_doi),
    theo_hang: Object.fromEntries(NHOM_HANG.map((h) => {
      const x = r.recordsets[4].find((y) => y.nhom === h) || {};
      return [h, { tong: x.tong || 0, moi: x.moi || 0, moi_truoc: x.moi_truoc || 0 }];
    })),
    hang_doi_an: r.recordsets[3].filter((x) => x.an_hang_doi),
  };
}

// ─── Ghi dữ liệu ─────────────────────────────────────
async function insertHoSo(pool, data, { nguon, nguonRef = null, thoiGianKhai = null, nguoi = null, bang = TS_TABLE }) {
  // mã hồ sơ: TS-... (Tiếp sinh mô tô) / TSO-... (Tiếp sinh ô tô) / DT-... (Đào tạo)
  const tienTo = bang === DT_TABLE ? "DT-" : laHangOTo(data.hang || normalizeHang(data.loai_hinh)) ? "TSO-" : "TS-";
  if (!data.dau_moi) data = { ...data, dau_moi: DAU_MOI_MAC_DINH };
  const req = pool.request();
  const cols = [];
  const vals = [];
  for (const [key, type] of Object.entries(EDITABLE)) {
    if (data[key] === undefined) continue;
    req.input(key, type, data[key]);
    cols.push(key);
    vals.push(`@${key}`);
  }
  for (const key of DATE_FIELDS) {
    if (data[key] === undefined) continue;
    req.input(key, mssql.VarChar(10), data[key]);
    cols.push(key);
    vals.push(`CONVERT(date, @${key}, 23)`);
  }
  req.input("nguon", mssql.VarChar(20), nguon);
  req.input("nguon_ref", mssql.NVarChar(100), nguonRef);
  req.input("nguoi", mssql.NVarChar(255), nguoi);
  req.input("tgk", mssql.VarChar(19), thoiGianKhai);
  cols.push("nguon", "nguon_ref", "nguoi_tiep_nhan", "thoi_gian_khai");
  vals.push("@nguon", "@nguon_ref", "@nguoi", "COALESCE(CONVERT(datetime, @tgk, 120), GETDATE())");

  const r = await req.query(`
    DECLARE @new TABLE (id INT);
    INSERT INTO ${bang} (${cols.join(", ")}) OUTPUT INSERTED.id INTO @new VALUES (${vals.join(", ")});
    DECLARE @id INT = (SELECT TOP 1 id FROM @new);
    DECLARE @ngay DATE = (SELECT CAST(thoi_gian_khai AS DATE) FROM ${bang} WHERE id = @id);
    -- số lớn nhất trong ngày + 1 (không dùng COUNT: xoá hồ sơ sẽ làm trùng mã)
    DECLARE @stt INT = (
      SELECT COALESCE(MAX(so_thu_tu), 0) + 1 FROM ${bang} WITH (UPDLOCK, HOLDLOCK)
      WHERE thoi_gian_khai >= @ngay AND thoi_gian_khai < DATEADD(day, 1, @ngay) AND id <> @id
    );
    -- Mã hồ sơ: TS- / TSO- (ô tô) + yyMMddHHmmss theo thời gian khai; trùng giây -> giây kế tiếp còn trống
    DECLARE @t DATETIME = (SELECT thoi_gian_khai FROM ${bang} WHERE id = @id);
    DECLARE @ma VARCHAR(30) = CONCAT('${tienTo}', FORMAT(@t, 'yyMMddHHmmss'));
    WHILE EXISTS (SELECT 1 FROM ${TS_TABLE} WITH (UPDLOCK, HOLDLOCK) WHERE ma_ho_so = @ma AND id <> @id)
       OR EXISTS (SELECT 1 FROM ${DT_TABLE} WITH (UPDLOCK, HOLDLOCK) WHERE ma_ho_so = @ma AND id <> @id)
    BEGIN
      SET @t = DATEADD(second, 1, @t);
      SET @ma = CONCAT('${tienTo}', FORMAT(@t, 'yyMMddHHmmss'));
    END
    UPDATE ${bang} SET so_thu_tu = @stt, ma_ho_so = @ma WHERE id = @id;
    SELECT @id AS id;
  `);
  return r.recordset[0].id;
}

async function updateFields(pool, id, data, { onlyEmpty = false } = {}) {
  const req = pool.request().input("id", mssql.Int, Number(id));
  const sets = [];
  for (const [key, type] of Object.entries(EDITABLE)) {
    if (data[key] === undefined) continue;
    req.input(key, type, data[key]);
    sets.push(onlyEmpty ? `${key} = COALESCE(NULLIF(${key}, ''), @${key})` : `${key} = @${key}`);
  }
  for (const key of DATE_FIELDS) {
    if (data[key] === undefined) continue;
    req.input(key, mssql.VarChar(10), data[key]);
    sets.push(
      onlyEmpty
        ? `${key} = COALESCE(${key}, CONVERT(date, @${key}, 23))`
        : `${key} = CONVERT(date, @${key}, 23)`,
    );
  }
  if (!sets.length) return false;
  await req.query(`UPDATE ${TABLE} SET ${sets.join(", ")}, updated_at = GETDATE() WHERE id = @id`);
  return true;
}

async function findOpenByCccd(pool, cccd, bang = TS_TABLE) {
  if (!cccd) return null;
  const r = await pool
    .request()
    .input("cccd", mssql.VarChar(20), cccd)
    .query(`SELECT TOP 1 id, trang_thai FROM ${bang} WHERE cccd = @cccd ORDER BY id DESC`);
  return r.recordset[0] || null;
}

/**
 * NV tiếp nhận (quét CCCD + bổ sung). Nếu CCCD đã có hồ sơ (vd HV đã tự khai qua Google Form)
 * thì gộp vào hồ sơ đó thay vì tạo mới.
 */
async function create(body = {}, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const data = cleanPayload(body);
  if (!data.ho_ten) throw httpError(400, "Thiếu họ và tên");
  if (!data.hang) data.hang = "A1";
  if (!data.khoa_hoc) data.khoa_hoc = khoaHocMacDinh(data.hang);
  if (!data.dau_moi) data.dau_moi = DAU_MOI_MAC_DINH;
  await ghiNhoDauMoi(pool, data.dau_moi);
  // Tiếp sinh / Đào tạo tách bảng: chỉ gộp với hồ sơ cùng bên
  const bang = body.vao_khoa ? DT_TABLE : TS_TABLE;
  const existing = await findOpenByCccd(pool, data.cccd, bang);
  if (existing) {
    await updateFields(pool, existing.id, data);
    if (body.da_doi_chieu_cccd) {
      await pool.request().input("id", mssql.Int, existing.id)
        .query(`UPDATE ${TABLE} SET da_doi_chieu_cccd = 1 WHERE id = @id`);
    }
    if (body.vao_khoa) await danhDauVaoKhoa(pool, existing.id, nguoi);
    await addLog(pool, existing.id, "cap_nhat", "Quét CCCD - gộp vào hồ sơ đã có", nguoi);
    await ghiNhanPhieuKham(pool, existing.id, body, nguoi);
    return { ...(await getById(existing.id, { withAnh: true })), da_ton_tai: true };
  }

  const id = await insertHoSo(pool, data, { nguon: body.nguon === "may_tinh" ? "may_tinh" : "cccd", nguoi, bang });
  if (body.da_doi_chieu_cccd) {
    await pool.request().input("id", mssql.Int, id)
      .query(`UPDATE ${TABLE} SET da_doi_chieu_cccd = 1 WHERE id = @id`);
  }
  await addLog(pool, id, "tao_moi", body.vao_khoa ? "Nhập DS hàng loạt (Vào khóa)" : "NV tiếp sinh nhập hồ sơ", nguoi);
  if (body.vao_khoa) await danhDauVaoKhoa(pool, id, nguoi);
  await ghiNhanPhieuKham(pool, id, body, nguoi);
  return getById(id, { withAnh: true });
}

/** Hồ sơ mới: NV đã tích "Đã nhận phiếu" khám SK trước khi lưu -> ghi thời điểm nhận (chỉ khi chưa có) */
async function ghiNhanPhieuKham(pool, id, body, nguoi) {
  if (!body.da_nhan_phieu_kham) return;
  const r = await pool.request().input("id", mssql.Int, Number(id))
    .query(`UPDATE ${TABLE} SET kham_nhan_phieu_at = GETDATE() WHERE id = @id AND kham_nhan_phieu_at IS NULL`);
  if (r.rowsAffected[0]) await addLog(pool, id, "nhan_phieu_kham", "Học viên đã nhận phiếu khám sức khoẻ", nguoi);
}

/** Nhập DS hàng loạt ở màn Vào khóa: đưa thẳng vào danh sách xếp lớp (không chờ kế toán thu phí) */
async function danhDauVaoKhoa(pool, id, nguoi) {
  await pool.request().input("id", mssql.Int, id).query(`UPDATE ${TABLE} SET nhap_vao_khoa = 1 WHERE id = @id`);
  await addLog(pool, id, "nhap_vao_khoa", "Đưa vào danh sách Vào khóa (nhập DS hàng loạt)", nguoi);
}

async function update(id, body = {}, nguoi = null, { giuTrangThai = false } = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const current = await getById(id);
  chanKhoaKeToan(current);
  if (!current) throw httpError(404, "Không tìm thấy hồ sơ");

  const data = cleanPayload(body);
  if (data.dau_moi !== undefined && !data.dau_moi) data.dau_moi = DAU_MOI_MAC_DINH;
  chanSuaKhiDaThu(current, data);
  if (data.dau_moi !== undefined) {
    await ghiNhoDauMoi(pool, data.dau_moi);
  }
  // Chỉ ghi các trường thực sự thay đổi (form gửi lại cả trường không sửa)
  const doi = truongThayDoi(current, data);
  const dataDoi = Object.fromEntries(doi.map((k) => [k, data[k]]));
  const changed = doi.length ? await updateFields(pool, id, dataDoi) : false;

  const extra = [];
  const req = pool.request().input("id", mssql.Int, Number(id));
  if (body.da_doi_chieu_cccd !== undefined) {
    req.input("dc", mssql.Bit, body.da_doi_chieu_cccd ? 1 : 0);
    extra.push("da_doi_chieu_cccd = @dc");
  }
  // Khám theo lịch trung tâm: tích "Đã nhận phiếu" -> lưu thời điểm nhận (bỏ tích -> xoá)
  const nhanPhieu = body.da_nhan_phieu_kham === undefined ? undefined : !!body.da_nhan_phieu_kham;
  if (nhanPhieu !== undefined && nhanPhieu !== !!current.kham_nhan_phieu_at) {
    extra.push(nhanPhieu ? "kham_nhan_phieu_at = GETDATE()" : "kham_nhan_phieu_at = NULL");
  }
  // Sửa thông tin hồ sơ đã duyệt / đã in: GIỮ NGUYÊN trạng thái (không đẩy về hàng chờ duyệt),
  // nội dung thay đổi (cũ -> mới) được ghi vào nhật ký hồ sơ.
  void giuTrangThai;
  if (extra.length) {
    await req.query(`UPDATE ${TABLE} SET ${extra.join(", ")}, updated_at = GETDATE() WHERE id = @id`);
  }
  if (nhanPhieu !== undefined && nhanPhieu !== !!current.kham_nhan_phieu_at) {
    await addLog(pool, id, "nhan_phieu_kham", nhanPhieu ? "Học viên đã nhận phiếu khám sức khoẻ" : "Bỏ đánh dấu đã nhận phiếu khám sức khoẻ", nguoi);
  }
  if (changed) {
    const hien = (v) => giaTriSoSanh(v) || "(trống)";
    const fields = doi.map((k) => (k === "anh_chan_dung" ? k : `${k}: ${hien(current[k])} → ${hien(data[k])}`)).join("; ");
    await addLog(pool, id, "cap_nhat", `Cập nhật: ${fields}`.slice(0, 1000), nguoi);
    await kiemTraDaBoSung(pool, id, nguoi);
  }
  return getById(id, { withAnh: true });
}

/** Ẩn / hiện lại hồ sơ trong "Hàng đợi tiếp nhận" (không đổi trạng thái hồ sơ) */
async function anHangDoi(id, an = true, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(id)).input("an", mssql.Bit, an ? 1 : 0)
    .query(`UPDATE ${TABLE} SET an_hang_doi = @an WHERE id = @id`);
  if (!r.rowsAffected[0]) throw httpError(404, "Không tìm thấy hồ sơ");
  await addLog(pool, id, "an_hang_doi", an ? "Ẩn khỏi hàng đợi tiếp nhận" : "Hiện lại trong hàng đợi tiếp nhận", nguoi);
  return { id: Number(id), an_hang_doi: !!an };
}

async function capNhatAnh(id, anh, nguoi = null) {
  await ensureTables();
  if (anh && !/^data:image\/(jpeg|png|webp);base64,/.test(anh)) {
    throw httpError(400, "Ảnh không hợp lệ");
  }
  if (anh && anh.length > 3 * 1024 * 1024) throw httpError(400, "Ảnh quá lớn (tối đa ~2MB)");
  const pool = await connectSQL();
  const current = await getById(id);
  chanKhoaKeToan(current);
  if (!current) throw httpError(404, "Không tìm thấy hồ sơ");
  const cu = (await pool.request().input("id", mssql.Int, Number(id))
    .query(`SELECT anh_chan_dung FROM ${TABLE} WHERE id = @id`)).recordset[0]?.anh_chan_dung || null;
  let giaTri = null;
  if (anh) {
    try {
      giaTri = await luuAnh(current, anh);
    } catch (e) {
      throw httpError(500, `Không lưu được ảnh ra ổ đĩa: ${e.message}`);
    }
  }
  await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .input("anh", mssql.VarChar(mssql.MAX), giaTri)
    .query(`UPDATE ${TABLE} SET anh_chan_dung = @anh, updated_at = GETDATE() WHERE id = @id`);
  // file cũ khác đường dẫn (ảnh tên kiểu cũ / khác tháng / khác đuôi) -> xoá cho gọn; cùng tên thì đã ghi đè
  if (cu && cu !== giaTri) await xoaAnh(cu);
  await addLog(pool, id, "chup_anh", anh ? "Cập nhật ảnh chân dung" : "Xoá ảnh chân dung", nguoi);
  await kiemTraDaBoSung(pool, id, nguoi);
  return getById(id, { withAnh: true });
}

async function duyet(id, nguoi = null, { xac_nhan: xacNhan = false } = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const current = await getById(id);
  chanKhoaKeToan(current);
  if (!current) throw httpError(404, "Không tìm thấy hồ sơ");
  if (current.trang_thai === TRANG_THAI.DA_IN) throw httpError(400, "Hồ sơ đã in, không cần duyệt lại");
  if (current.trang_thai === TRANG_THAI.BO_HOC) throw httpError(400, "Học viên đã bỏ học");
  const vanDe = vanDeHoSo(current);
  if (vanDe.length && !xacNhan) {
    throw httpError(400, `Hồ sơ còn vấn đề: ${vanDe.join("; ")} — cần xác nhận để duyệt có điều kiện`);
  }
  const lyDo = vanDe.length ? vanDe.join("; ").slice(0, 500) : null;
  await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .input("nguoi", mssql.NVarChar(255), nguoi)
    .input("ly_do", mssql.NVarChar(500), lyDo)
    .input("cbs", mssql.Bit, vanDe.length ? 1 : 0)
    .query(`UPDATE ${TABLE}
            SET trang_thai = '${TRANG_THAI.DA_DUYET}', duyet_at = GETDATE(), nguoi_duyet = @nguoi,
                ly_do_bo_sung = @ly_do, can_bo_sung_sau = @cbs, updated_at = GETDATE()
            WHERE id = @id`);
  await addLog(pool, id, "duyet", vanDe.length ? `Duyệt có điều kiện — cần bổ sung: ${lyDo}` : "Duyệt hồ sơ", nguoi);
  return getById(id, { withAnh: true });
}

async function traBoSung(id, lyDo, nguoi = null) {
  await ensureTables();
  if (!lyDo || !String(lyDo).trim()) throw httpError(400, "Vui lòng nhập nội dung cần bổ sung");
  const pool = await connectSQL();
  const current = await getById(id);
  chanKhoaKeToan(current);
  if (!current) throw httpError(404, "Không tìm thấy hồ sơ");
  await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .input("ly_do", mssql.NVarChar(500), String(lyDo).trim().slice(0, 500))
    .query(`UPDATE ${TABLE}
            SET trang_thai = '${TRANG_THAI.CAN_BO_SUNG}', ly_do_bo_sung = @ly_do,
                duyet_at = NULL, nguoi_duyet = NULL, updated_at = GETDATE()
            WHERE id = @id`);
  await addLog(pool, id, "tra_bo_sung", lyDo, nguoi);
  return getById(id, { withAnh: true });
}

/** HV đã bổ sung xong -> đưa lại vào hàng chờ duyệt */
async function moLai(id, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const current = await getById(id);
  chanKhoaKeToan(current);
  if (!current) throw httpError(404, "Không tìm thấy hồ sơ");
  if (current.trang_thai !== TRANG_THAI.CAN_BO_SUNG) return current;
  await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .query(`UPDATE ${TABLE} SET trang_thai = '${TRANG_THAI.CHO_DUYET}', updated_at = GETDATE() WHERE id = @id`);
  await addLog(pool, id, "mo_lai", "Đã bổ sung, chuyển lại chờ duyệt", nguoi);
  return getById(id, { withAnh: true });
}

async function danhDauIn(id, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const current = await getById(id, { withAnh: true });
  if (!current) throw httpError(404, "Không tìm thấy hồ sơ");
  if (![TRANG_THAI.DA_DUYET, TRANG_THAI.DA_IN].includes(current.trang_thai)) {
    throw httpError(400, "Hồ sơ phải được duyệt trước khi in");
  }
  await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .query(`UPDATE ${TABLE}
            SET trang_thai = '${TRANG_THAI.DA_IN}', in_at = COALESCE(in_at, GETDATE()),
                so_lan_in = so_lan_in + 1, updated_at = GETDATE()
            WHERE id = @id`);
  await addLog(pool, id, "in", current.so_lan_in ? `In lại lần ${current.so_lan_in + 1}` : "In hồ sơ", nguoi);
  return getById(id, { withAnh: true });
}

async function remove(id, nguoi = null, { tuCtv = false } = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const current = await getById(id);
  if (!current) throw httpError(404, "Không tìm thấy hồ sơ");
  chanKhoaKeToan(current);
  if (tuCtv) {
    // Quản lý CTV: xoá được cả hồ sơ đã gửi kế toán (rút khỏi đợt) nếu kế toán chưa duyệt / chưa thu đồng nào và chưa vào lớp
    if (current.kt_duyet_at) throw httpError(400, "Kế toán đã duyệt thu — không xoá được");
    if (current.lop_id) throw httpError(400, "Học viên đang trong lớp — bỏ khỏi lớp trước khi xoá");
    const pt = await pool.request().input("id", mssql.Int, Number(id))
      .query(`SELECT CASE WHEN OBJECT_ID('phieu_thu_tiep_sinh') IS NULL THEN 0 ELSE (SELECT COUNT(*) FROM phieu_thu_tiep_sinh WHERE ho_so_id = @id) END AS n`);
    if (pt.recordset[0].n) throw httpError(400, "Kế toán đã có phiếu thu — không xoá được");
  } else {
    if (current.trang_thai === TRANG_THAI.DA_IN) throw httpError(400, "Không xoá được hồ sơ đã in");
    if (current.kt_duyet_at || current.nop_kt_at) throw httpError(400, "Hồ sơ đã nộp / đã thu ở kế toán, không xoá được");
  }
  if (current.tien_duoc_chuyen > 0) throw httpError(400, "Hồ sơ đang nhận tiền chuyển từ HV khác, không xoá được");
  const duLieu = { ...current };
  delete duLieu.thieu_truong;
  delete duLieu.canh_bao;
  await pool
    .request()
    .input("id", mssql.Int, Number(id))
    .input("ma", mssql.VarChar(30), current.ma_ho_so)
    .input("ten", mssql.NVarChar(255), current.ho_ten)
    .input("cccd", mssql.VarChar(20), current.cccd)
    .input("sdt", mssql.VarChar(30), current.dien_thoai)
    .input("lh", mssql.NVarChar(100), current.loai_hinh)
    .input("tt", mssql.VarChar(20), current.trang_thai)
    .input("tgk", mssql.VarChar(19), current.thoi_gian_khai)
    .input("dl", mssql.NVarChar(mssql.MAX), JSON.stringify(duLieu))
    .input("nguoi", mssql.NVarChar(255), nguoi)
    .query(`
      INSERT INTO ${XOA_TABLE} (ho_so_id, ma_ho_so, ho_ten, cccd, dien_thoai, loai_hinh, trang_thai, thoi_gian_khai, du_lieu, nguoi_xoa)
      VALUES (@id, @ma, @ten, @cccd, @sdt, @lh, @tt, CONVERT(datetime, @tgk, 120), @dl, @nguoi);
      DELETE FROM ${LOG_TABLE} WHERE ho_so_id = @id;
      DELETE FROM ${TABLE} WHERE id = @id;
    `);
  console.log(`[tiepSinh] ${nguoi || "?"} xoá hồ sơ ${current.ma_ho_so} (${current.ho_ten})`);
  return { id: Number(id) };
}

// ─── Quản lý CTV: sửa / xoá học viên ─────────────────────
const SUA_CTV = ["ho_ten", "ngay_sinh", "gioi_tinh", "cccd", "dien_thoai", "dia_chi", "loai_hinh", "kham_suc_khoe", "gplx_hang", "ghi_chu"];

/** Sửa thông tin học viên ở màn Quản lý CTV (không đưa hồ sơ về "chờ duyệt") */
async function suaHocVienCtv(id, body = {}, nguoi = null) {
  const data = Object.fromEntries(SUA_CTV.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  if (!Object.keys(data).length) throw httpError(400, "Không có gì để cập nhật");
  if (data.ho_ten !== undefined && !String(data.ho_ten || "").trim()) throw httpError(400, "Họ tên không được để trống");
  if (data.cccd && !/^\d{9,12}$/.test(String(data.cccd).replace(/\s+/g, ""))) throw httpError(400, "CCCD phải gồm 9–12 chữ số");
  const current = await getById(id);
  if (!current) throw httpError(404, "Không tìm thấy học viên");
  if (data.loai_hinh !== undefined && data.loai_hinh !== current.loai_hinh && current.lop_id) {
    throw httpError(400, "Học viên đang trong lớp — bỏ khỏi lớp trước khi đổi hạng");
  }
  return update(id, data, nguoi, { giuTrangThai: true });
}

/** Xoá học viên ở màn Quản lý CTV -> { da_xoa: [id], loi: ["Tên: lý do"] } */
async function xoaHocVienCtv(ids = [], nguoi = null) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Number.isInteger))];
  if (!list.length) throw httpError(400, "Chưa chọn học viên");
  const daXoa = [];
  const loi = [];
  for (const id of list) {
    try {
      await remove(id, nguoi, { tuCtv: true });
      daXoa.push(id);
    } catch (e) {
      const hs = await getById(id).catch(() => null);
      loi.push(`${hs?.ho_ten || `#${id}`}: ${e.message}`);
    }
  }
  if (!daXoa.length) throw httpError(400, `Không xoá được: ${loi.join("; ")}`);
  return { da_xoa: daXoa, loi };
}

// ─── Nghiệp vụ sau duyệt: chuyển học phí / chuyển hạng / chuyển phí khám / bỏ học ───
// Chưa có kế toán: "phải thu" = giá theo bảng giá (hoặc nhập tay). Tiền HV khác chuyển sang
// được cộng dồn vào tien_duoc_chuyen -> Còn phải thu = Phải thu − tien_duoc_chuyen.
const GIA_KEY = {
  "Hạng A1": "gia_a1",
  "Hạng A - Xe côn tay (A)": "gia_a_con_tay",
  "Hạng A - Xe tay ga (A.02)": "gia_a_tay_ga",
  // Ô tô
  "Hạng B1 - Ô tô số tự động": "gia_b1",
  "Hạng B2 - Ô tô số sàn": "gia_b2",
  "Hạng C1 - Ô tô tải": "gia_c1",
};
const HANG_O_TO = ["B", "B1", "B2", "C", "C1"];
const laHangOTo = (hang) => HANG_O_TO.includes(String(hang || "").toUpperCase());
const KHAM_TRUNG_TAM = "Khám theo lịch trung tâm";
const TU_KHAM = "Tự khám - tự nộp";
const DA_DUYET_XONG = [TRANG_THAI.DA_DUYET, TRANG_THAI.DA_IN];

const soTien = (v) => {
  const s = String(v ?? "").replace(/[^\d]/g, "");
  return s ? Number(s) : null;
};
const vnd = (n) => `${Number(n || 0).toLocaleString("vi-VN")} đ`;

/** Biểu giá áp dụng cho ngày (yyyy-mm-dd) -> { gia_a1, ..., bang_gia_id } (giá null = chưa có biểu giá cho ngày đó) */
function giaTheoNgay(cfg, ngay, loai = "moto", dauMoi = null) {
  if (!cfg?.bang_gia) return { ...(cfg || {}), chi_tiet: chiTietBangGia(cfg || {}) }; // cấu hình cũ không kèm bảng giá
  const d = String(ngay || todayStr()).slice(0, 10);
  const tim = (ds) => ds?.find((b) => b.loai === loai && b.tu_ngay <= d && (!b.den_ngay || b.den_ngay >= d));
  // CTV có bảng giá riêng hiệu lực vào ngày đó -> dùng bảng giá CTV, không thì bảng giá chung
  const bg = (dauMoi && tim(cfg.bang_gia_ctv?.[String(dauMoi).trim()])) || tim(cfg.bang_gia);
  return {
    ...Object.fromEntries(GIA_THEO_LOAI[loai].map((k) => [k, bg?.[k] ?? null])),
    bang_gia_id: bg?.id ?? null,
    chi_tiet: bg ? bg.chi_tiet || chiTietBangGia(bg) : null,
  };
}

/** chi_tiet của biểu giá (JSON) hoặc dựng từ cột cũ: học phí = gia_*, phí SK = phi_kham_suc_khoe */
function chiTietBangGia(b = {}) {
  let ct = b.chi_tiet;
  if (typeof ct === "string") {
    try { ct = JSON.parse(ct); } catch { ct = null; }
  }
  if (ct && Array.isArray(ct.khoan) && ct.hang) return ct;
  const hang = {};
  for (const h of Object.values(HANG_THEO_LOAI).flat()) {
    hang[h] = { hoc_phi: soTien(b[h]), phi_sk: soTien(b.phi_kham_suc_khoe), phi_sh: null, phi_gplx: null, phi_khac: null };
  }
  return { khoan: ["hoc_phi", "phi_sk"], hang, giam_tru_gplx: soTien(b.giam_tru_gplx) };
}

/** Các khoản của 1 hạng trong biểu giá -> { bat: [...], hoc_phi, phi_sk, phi_sh, phi_gplx, phi_khac } (null hết = chưa có biểu giá) */
function khoanCua(g, key) {
  const ct = g?.chi_tiet;
  if (!ct || !key) return { bat: [], hoc_phi: null, phi_sk: null, phi_sh: null, phi_gplx: null, phi_khac: null, khong_co: true };
  return { bat: ct.khoan, ...Object.fromEntries(KHOAN_THU.map((k) => [k, ct.hang?.[key]?.[k] ?? null])) };
}
/** Hồ sơ học ô tô hay mô tô -> bảng giá tương ứng */
const loaiGiaHoSo = (hs) => (KEY_OTO.includes(GIA_KEY[hs?.loai_hinh]) || laHangOTo(hs?.hang) ? "oto" : "moto");
/** Giá tính theo ngày học viên khai hồ sơ (chưa có -> hôm nay), theo bảng giá mô tô / ô tô; CTV có bảng giá riêng -> theo bảng giá CTV */
const giaHoSo = (cfg, hs) => giaTheoNgay(cfg, hs?.thoi_gian_khai || hs?.created_at, loaiGiaHoSo(hs), hs?.dau_moi);

/** Giống tinhPhaiThu ở FE -> { tong, hocPhi, phiKham } (null = chưa có giá) */
function tinhPhaiThu(hs, cfg) {
  const g = giaHoSo(cfg, hs);
  const key = GIA_KEY[hs.loai_hinh];
  const k = khoanCua(g, key);
  // Bảng giá ô tô theo đầu mối: học phí theo loại đầu mối của HV (TT / LK / CBNV); loại đó chưa có giá -> chưa có giá
  if (g?.chi_tiet?.kieu === KIEU_DAU_MOI && key) k.hoc_phi = hocPhiOto(g.chi_tiet, key, hs);
  const bat = (x) => k.bat.includes(x);
  // Học phí tắt -> 0; bật mà hạng chưa có giá -> null (chưa có giá)
  const giaGoc = k.khong_co ? null : bat("hoc_phi") ? k.hoc_phi : 0;
  // HV mô tô đã có GPLX ô tô -> giảm trừ học phí (không áp dụng cho học viên học ô tô)
  // HV mô tô đã có GPLX ô tô: bảng giá có khoản Phí GPLX -> không thu Phí GPLX; bảng giá cũ (không bật Phí GPLX) -> giảm trừ vào học phí
  const coGplxOto = !!hs.gplx_hang && !laHangOTo(hs.hang || normalizeHang(hs.loai_hinh));
  const giamTru = coGplxOto && !bat("phi_gplx") ? soTien(g.chi_tiet?.giam_tru_gplx ?? g.giam_tru_gplx) || 0 : 0;
  const hocPhi = giaGoc === null ? null : Math.max(0, giaGoc - giamTru);
  // Phí SK chỉ thu khi khám theo lịch trung tâm; các khoản khác bật mà để trống = 0
  const phiKham = hs.kham_suc_khoe === KHAM_TRUNG_TAM && bat("phi_sk") ? k.phi_sk ?? 0 : 0;
  const phiSh = bat("phi_sh") ? k.phi_sh || 0 : 0;
  const phiGplx = bat("phi_gplx") && !coGplxOto ? k.phi_gplx || 0 : 0;
  const phiKhac = bat("phi_khac") ? k.phi_khac || 0 : 0;
  const phiThem = phiSh + phiGplx + phiKhac;
  // Ô tô (bảng giá theo mã): tổng = học phí + TSHS (phi_khac) + TSSK (phi_sk), tách theo khoản:
  // đợt Tiếp sinh gửi lên chỉ có TSHS / TSSK (tiền tiếp sinh thu), màn kế toán chỉ thu học phí (KHOAN_TS_OTO)
  const chiTiet = { phiSh, phiGplx, phiKhac, khoanBat: k.bat };
  const nhapTay = soTien(hs.tong_thu);
  if (nhapTay !== null) {
    return { tong: nhapTay, hocPhi: Math.max(0, nhapTay - phiKham - phiThem), phiKham, ...chiTiet };
  }
  return { tong: hocPhi === null ? null : hocPhi + phiKham + phiThem, hocPhi, phiKham, ...chiTiet };
}

/** HV đã có trong danh sách học viên của khoá (theo CCCD) -> mã khoá | null */
async function timKhoaDaVao(pool, cccd) {
  if (!cccd || !/^\d{9,12}$/.test(String(cccd))) return null;
  const r = await pool
    .request()
    .input("cccd", mssql.VarChar(20), String(cccd))
    .query(`SELECT TOP 1 ma_khoa FROM hoc_vien WITH (NOLOCK)
            WHERE cccd = @cccd AND ma_khoa IS NOT NULL AND ma_khoa <> '' ORDER BY id DESC`)
    .catch(() => ({ recordset: [] }));
  return r.recordset[0]?.ma_khoa || null;
}

async function layHoSo(id, ten = "hồ sơ") {
  const hs = await getById(id);
  if (!hs) throw httpError(404, `Không tìm thấy ${ten}`);
  chanKhoaKeToan(hs);
  return hs;
}

function canDaDuyet(hs, { choBoHoc = false } = {}) {
  if (DA_DUYET_XONG.includes(hs.trang_thai)) return;
  if (choBoHoc && hs.trang_thai === TRANG_THAI.BO_HOC) return;
  throw httpError(400, "Chỉ thực hiện được với hồ sơ đã duyệt");
}

/** Chạy các câu lệnh trong 1 transaction: fn(tx, log) */
async function trongGiaoDich(fn) {
  const pool = await connectSQL();
  const tx = new mssql.Transaction(pool);
  await tx.begin();
  try {
    const log = (hoSoId, hanhDong, noiDung, nguoi, { soTien: st = null, doiTac = null } = {}) =>
      new mssql.Request(tx)
        .input("id", mssql.Int, hoSoId)
        .input("hd", mssql.VarChar(30), hanhDong)
        .input("nd", mssql.NVarChar(1000), String(noiDung || "").slice(0, 1000))
        .input("ng", mssql.NVarChar(255), nguoi || null)
        .input("st", mssql.Int, st)
        .input("dt", mssql.Int, doiTac)
        .query(`INSERT INTO ${LOG_TABLE}(ho_so_id, hanh_dong, noi_dung, nguoi, so_tien, doi_tac_id)
                VALUES (@id, @hd, @nd, @ng, @st, @dt)`);
    const out = await fn(tx, log);
    await tx.commit();
    return out;
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  }
}

const tenHs = (hs) => `${hs.ho_ten} (${hs.ma_ho_so})`;
const ghiChuThem = (body) => (body.ghi_chu && String(body.ghi_chu).trim() ? ` — ${String(body.ghi_chu).trim()}` : "");

async function nguoiNhanHopLe(fromId, denId) {
  if (!denId) throw httpError(400, "Vui lòng chọn học viên nhận");
  if (Number(denId) === Number(fromId)) throw httpError(400, "Không thể chuyển cho chính học viên này");
  const b = await layHoSo(denId, "học viên nhận");
  if (b.trang_thai === TRANG_THAI.BO_HOC) throw httpError(400, "Học viên nhận đã bỏ học");
  return b;
}

function congTien(tx, id, soTienCong) {
  return new mssql.Request(tx)
    .input("id", mssql.Int, id)
    .input("st", mssql.Int, soTienCong)
    .query(`UPDATE ${TABLE} SET tien_duoc_chuyen = tien_duoc_chuyen + @st, updated_at = GETDATE() WHERE id = @id`);
}

/** 8. Chuyển toàn bộ học phí HV A -> HV B */
async function chuyenHocPhi(id, body = {}, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const a = await layHoSo(id);
  canDaDuyet(a, { choBoHoc: true });
  const b = await nguoiNhanHopLe(id, body.den_id);
  const daChuyen = await pool
    .request()
    .input("id", mssql.Int, a.id)
    .query(`SELECT TOP 1 1 AS x FROM ${LOG_TABLE} WHERE ho_so_id = @id AND hanh_dong = 'chuyen_hoc_phi_di'`);
  if (daChuyen.recordset.length) throw httpError(400, "Học phí của học viên này đã được chuyển trước đó");
  const khoa = await timKhoaDaVao(pool, a.cccd);
  if (khoa) throw httpError(400, `Học viên đã vào khoá ${khoa} — không chuyển học phí được`);

  const cfg = await getCauHinh();
  const soTienChuyen = soTien(body.so_tien) ?? tinhPhaiThu(a, cfg).hocPhi;
  if (!soTienChuyen) throw httpError(400, "Chưa xác định được học phí (kiểm tra bảng giá ở Phòng Kế toán)");
  const gc = ghiChuThem(body);

  await trongGiaoDich(async (tx, log) => {
    await congTien(tx, b.id, soTienChuyen);
    await log(a.id, "chuyen_hoc_phi_di", `Chuyển toàn bộ học phí ${vnd(soTienChuyen)} sang ${tenHs(b)}${gc}`, nguoi,
      { soTien: -soTienChuyen, doiTac: b.id });
    await log(b.id, "chuyen_hoc_phi_den", `Nhận học phí ${vnd(soTienChuyen)} từ ${tenHs(a)}${gc}`, nguoi,
      { soTien: soTienChuyen, doiTac: a.id });
  });
  return { from: await getById(a.id, { withAnh: true }), to: await getById(b.id), so_tien: soTienChuyen };
}

/**
 * 9. Chuyển hạng (kể cả khi đã in, kể cả khi kế toán đã thu) — chỉ khoá khi HV đã được xếp vào lớp (vào khoá) bên Đào tạo.
 * Chuyển bao nhiêu lần cũng được: lần trước chưa được kế toán duyệt -> thay bằng lần mới (kế toán chỉ duyệt 1 lần, chênh lệch tính gộp
 * từ hạng trước lần chuyển đầu tiên chưa duyệt).
 * Bắt buộc kèm ảnh minh chứng (body.anh_minh_chung: data URL, tối đa 5 ảnh). Luôn gửi yêu cầu cho kế toán duyệt:
 *  - không chênh giá: chỉ báo, kế toán bấm duyệt;
 *  - chênh giá: chờ kế toán thu thêm / hoàn tiền — trong lúc chờ, HV chưa hiện ở danh sách Đào tạo.
 */
async function chuyenHang(id, body = {}, nguoi = null) {
  await ensureTables();
  const a = await layHoSo(id);
  canDaDuyet(a);
  if (a.lop_id) throw httpError(423, "Học viên đã được xếp vào khoá học bên Đào tạo — không chuyển hạng được");
  const moi = String(body.loai_hinh || "").trim();
  if (!GIA_KEY[moi]) throw httpError(400, "Loại hình học mới không hợp lệ");
  if (moi === a.loai_hinh) throw httpError(400, "Học viên đang học loại hình này");
  const anhMc = (Array.isArray(body.anh_minh_chung) ? body.anh_minh_chung : [body.anh_minh_chung]).filter(Boolean);
  if (!anhMc.length) throw httpError(400, "Cần đính kèm ảnh minh chứng chuyển hạng (chụp màn hình / ảnh giấy tờ)");
  if (anhMc.length > 5) throw httpError(400, "Tối đa 5 ảnh minh chứng");
  if (anhMc.some((x) => !/^data:image\/(jpeg|png|webp);base64,/.test(String(x)))) throw httpError(400, "Ảnh minh chứng không hợp lệ (chỉ nhận JPG, PNG, WEBP)");

  const pool = await connectSQL();
  const [cfg, ns] = await Promise.all([
    getCauHinh(),
    pool.request().input("id", mssql.Int, a.id).query(`
      SELECT ${NOP_KT_COLUMNS}, nop_kt_at, nop_kt_so_tien, ISNULL(nhap_vao_khoa, 0) AS nhap_vao_khoa,
        (SELECT ISNULL(SUM(p.so_tien), 0) FROM phieu_thu_tiep_sinh p WITH (NOLOCK) WHERE p.ho_so_id = h.id) AS da_thu
      FROM ${TABLE} h WHERE id = @id`).catch(() =>
      // chưa có bảng phiếu thu (chưa mở màn kế toán lần nào)
      pool.request().input("id", mssql.Int, a.id).query(`
        SELECT ${NOP_KT_COLUMNS}, nop_kt_at, nop_kt_so_tien, ISNULL(nhap_vao_khoa, 0) AS nhap_vao_khoa, 0 AS da_thu
        FROM ${TABLE} h WHERE id = @id`)),
  ]);
  const goc = ns.recordset[0];
  // Lần chuyển hạng trước chưa được kế toán duyệt (cũ nhất) -> gộp: tính chênh lệch từ hạng trước lần đó
  const choCu = (await pool.request().input("id", mssql.Int, a.id).query(`
    SELECT TOP 1 id, tu_loai_hinh, phai_thu_cu FROM ${CHUYEN_HANG_TABLE} WHERE ho_so_id = @id AND trang_thai = 'cho_duyet' ORDER BY id`)).recordset[0];
  const cu = tinhPhaiThu(a, cfg).tong;
  const sau = tinhPhaiThu({ ...a, loai_hinh: moi, tong_thu: null }, cfg).tong;
  if (cu === null || sau === null) throw httpError(400, "Chưa có giá của hạng cũ/mới (Kế toán cài đặt bảng giá)");
  const chenh = sau - cu;
  const ketQua =
    chenh < 0 ? `dư ${vnd(-chenh)} (hoàn lại hoặc chuyển cho HV khác)` : chenh > 0 ? `thu thêm ${vnd(chenh)}` : "không chênh lệch";
  // Số phải thu kế toán theo hạng mới (đã trừ chiết khấu / tiền được chuyển)
  const ktCu = goc ? rowNopKt(goc, cfg).so_tien : null;
  const ktMoi = goc ? rowNopKt({ ...goc, loai_hinh: moi, hang: normalizeHang(moi), tong_thu: null }, cfg).so_tien : null;
  // Luôn báo kế toán; chênh giá (tính gộp với lần chưa duyệt) -> chặn ở danh sách Đào tạo cho tới khi kế toán thu thêm / hoàn tiền và duyệt
  const guiKt = true;
  const tuLoai = choCu ? choCu.tu_loai_hinh : a.loai_hinh || a.hang || null;
  const giaTruoc = choCu && choCu.phai_thu_cu !== null ? choCu.phai_thu_cu : ktCu ?? cu;
  const giaSau = ktMoi ?? sau;
  const chenhGop = giaSau - giaTruoc;
  const chan = chenhGop !== 0;
  // Khoá học đổi theo hạng mới (mô tô <-> ô tô) nếu đang để mặc định
  const hangMoi = normalizeHang(moi);
  const khoaMoi = !a.khoa_hoc || a.khoa_hoc === khoaHocMacDinh(a.hang) ? khoaHocMacDinh(hangMoi) : a.khoa_hoc;

  const yc = await trongGiaoDich(async (tx, log) => {
    await new mssql.Request(tx)
      .input("id", mssql.Int, a.id)
      .input("lh", mssql.NVarChar(100), moi)
      .input("hang", mssql.NVarChar(10), hangMoi)
      .input("kh", mssql.NVarChar(255), khoaMoi)
      .input("st", mssql.Int, ktMoi)
      .query(`UPDATE ${TABLE}
              SET loai_hinh = @lh, hang = @hang, khoa_hoc = @kh, tong_thu = NULL,
                  nop_kt_so_tien = CASE WHEN nop_kt_at IS NOT NULL THEN @st ELSE nop_kt_so_tien END,
                  trang_thai = '${TRANG_THAI.DA_DUYET}', updated_at = GETDATE()
              WHERE id = @id`);
    let ycId = null;
    if (choCu) {
      await new mssql.Request(tx).input("id", mssql.Int, a.id).query(`
        UPDATE ${CHUYEN_HANG_TABLE} SET trang_thai = 'thay_the', kt_at = GETDATE(), kt_ghi_chu = N'Đã thay bằng lần chuyển hạng sau'
        WHERE ho_so_id = @id AND trang_thai = 'cho_duyet'`);
    }
    if (guiKt) {
      const ins = await new mssql.Request(tx)
        .input("id", mssql.Int, a.id)
        .input("tu", mssql.NVarChar(100), tuLoai)
        .input("den", mssql.NVarChar(100), moi)
        .input("cu", mssql.Int, giaTruoc)
        .input("moi", mssql.Int, giaSau)
        .input("chenh", mssql.Int, chenhGop)
        .input("dt", mssql.Int, Number(goc.da_thu) || 0)
        .input("chan", mssql.Bit, chan)
        .input("gc", mssql.NVarChar(500), String(body.ghi_chu || "").trim().slice(0, 500) || null)
        .input("ng", mssql.NVarChar(255), nguoi || null)
        .query(`INSERT INTO ${CHUYEN_HANG_TABLE}(ho_so_id, tu_loai_hinh, den_loai_hinh, phai_thu_cu, phai_thu_moi, chenh, da_thu, chan, ghi_chu, nguoi_gui)
                OUTPUT INSERTED.id VALUES (@id, @tu, @den, @cu, @moi, @chenh, @dt, @chan, @gc, @ng)`);
      ycId = ins.recordset[0].id;
      // Lưu ảnh minh chứng ra ổ đĩa: minh-chung/YYYY/MM/<mã hồ sơ>-chuyen-hang-<id yêu cầu>-<n>
      const files = [];
      for (let i = 0; i < anhMc.length; i++) files.push(await luuMinhChung(a, anhMc[i], `chuyen-hang-${ycId}-${i + 1}`));
      await new mssql.Request(tx).input("id", mssql.Int, ycId).input("anh", mssql.NVarChar(mssql.MAX), JSON.stringify(files))
        .query(`UPDATE ${CHUYEN_HANG_TABLE} SET anh_minh_chung = @anh WHERE id = @id`);
      await new mssql.Request(tx).input("id", mssql.Int, a.id).input("yc", mssql.Int, chan ? ycId : null)
        .query(`UPDATE ${TABLE} SET cho_kt_chuyen_hang = @yc WHERE id = @id`);
    }
    const gop = choCu ? ` — thay lần chuyển chưa duyệt (tính gộp từ ${tuLoai})` : "";
    const guiNote = `${gop}${chan ? " — đã báo kế toán, chờ kế toán thu thêm / hoàn tiền" : " — đã báo kế toán (không phát sinh chi phí)"} (kèm ${anhMc.length} ảnh minh chứng)`;
    await log(a.id, "chuyen_hang",
      `Chuyển hạng: ${a.loai_hinh || a.hang} → ${moi}. Phải thu ${vnd(cu)} → ${vnd(sau)}: ${ketQua}${ghiChuThem(body)}${guiNote}`, nguoi,
      { soTien: chenh });
    return ycId;
  });
  return {
    hs: await getById(a.id, { withAnh: true }), chenh_lech: chenh, phai_thu_cu: cu, phai_thu_moi: sau,
    gui_ke_toan: guiKt, cho_ke_toan: chan, yeu_cau_id: yc,
  };
}


/** Lịch sử chuyển hạng của 1 hồ sơ (kèm số ảnh minh chứng) */
async function lichSuChuyenHang(hoSoId) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(hoSoId)).query(`
    SELECT id, ho_so_id, tu_loai_hinh, den_loai_hinh, phai_thu_cu, phai_thu_moi, chenh, chan, trang_thai, ghi_chu, nguoi_gui,
      CONVERT(varchar(19), created_at, 120) AS created_at, kt_xu_ly, kt_so_tien, kt_ghi_chu, kt_nguoi,
      CONVERT(varchar(19), kt_at, 120) AS kt_at, anh_minh_chung
    FROM ${CHUYEN_HANG_TABLE} WITH (NOLOCK) WHERE ho_so_id = @id ORDER BY id DESC`);
  return r.recordset.map(({ anh_minh_chung: a, ...x }) => {
    let n = 0;
    try { n = (JSON.parse(a || "[]") || []).length; } catch { n = 0; }
    return { ...x, so_anh: n };
  });
}

/** Ảnh minh chứng của 1 lần chuyển hạng -> danh sách data URL */
async function anhChuyenHang(ycId) {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().input("id", mssql.Int, Number(ycId)).query(`SELECT anh_minh_chung FROM ${CHUYEN_HANG_TABLE} WHERE id = @id`);
  if (!r.recordset[0]) throw httpError(404, "Không tìm thấy lần chuyển hạng");
  let ds = [];
  try { ds = JSON.parse(r.recordset[0].anh_minh_chung || "[]") || []; } catch { ds = []; }
  return (await Promise.all(ds.map((f) => docAnh(f)))).filter(Boolean);
}

/** 10. Phí khám sức khoẻ: HV đã tự khám -> hoàn tiền hoặc chuyển sang HV khác */
async function chuyenPhiKham(id, body = {}, nguoi = null) {
  await ensureTables();
  const a = await layHoSo(id);
  canDaDuyet(a, { choBoHoc: true });
  // Kế toán đã thu vẫn chuyển được — chỉ khoá khi học viên đã vào khoá học bên Đào tạo
  if (a.lop_id || a.khai_giang_at) throw httpError(423, "Học viên đã vào khoá học — không chuyển phí khám sức khoẻ được");
  const khoaVao = await timKhoaDaVao(await connectSQL(), a.cccd);
  if (khoaVao) throw httpError(423, `Học viên đã vào khoá ${khoaVao} — không chuyển phí khám sức khoẻ được`);
  if (a.kham_suc_khoe !== KHAM_TRUNG_TAM) throw httpError(400, "Học viên không đóng phí khám sức khoẻ tại trung tâm");
  const cfg = await getCauHinh();
  const tp = tinhPhaiThu(a, cfg);
  const phi = tp.phiKhamTs ?? tp.phiKham;
  if (!phi) throw httpError(400, "Chưa có phí khám sức khoẻ trong bảng giá (Kế toán cài đặt)");
  const b = body.hinh_thuc === "hoan" ? null : await nguoiNhanHopLe(id, body.den_id);
  const gc = ghiChuThem(body);

  await trongGiaoDich(async (tx, log) => {
    await new mssql.Request(tx)
      .input("id", mssql.Int, a.id)
      .input("tk", mssql.NVarChar(100), TU_KHAM)
      .input("phi", mssql.Int, phi)
      .query(`UPDATE ${TABLE}
              SET kham_suc_khoe = @tk,
                  tong_thu = CASE WHEN tong_thu IS NULL THEN NULL WHEN tong_thu > @phi THEN tong_thu - @phi ELSE 0 END,
                  updated_at = GETDATE()
              WHERE id = @id`);
    if (b) {
      await congTien(tx, b.id, phi);
      await log(a.id, "chuyen_phi_kham_di", `Đã tự khám — chuyển phí khám ${vnd(phi)} sang ${tenHs(b)}${gc}`, nguoi,
        { soTien: -phi, doiTac: b.id });
      await log(b.id, "chuyen_phi_kham_den", `Nhận phí khám ${vnd(phi)} từ ${tenHs(a)}${gc}`, nguoi,
        { soTien: phi, doiTac: a.id });
    } else {
      await log(a.id, "hoan_phi_kham", `Đã tự khám — hoàn lại phí khám ${vnd(phi)} cho học viên${gc}`, nguoi, { soTien: -phi });
    }
  });
  return { from: await getById(a.id, { withAnh: true }), to: b ? await getById(b.id) : null, so_tien: phi };
}

/** 11. Bỏ học. Đã vào khoá -> chỉ trả lại giấy khám sức khoẻ */
async function boHoc(id, body = {}, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const a = await getById(id); // không chặn khoá khai giảng
  if (!a) throw httpError(404, "Không tìm thấy hồ sơ");
  canDaDuyet(a);
  const lyDo = String(body.ly_do || "").trim();
  if (!lyDo) throw httpError(400, "Vui lòng nhập lý do bỏ học");
  const khoa = await timKhoaDaVao(pool, a.cccd);
  const daVaoKhoa = !!khoa || !!body.da_vao_khoa;
  let xuLy;
  let den = null; // HV nhận học phí (giữ lại để chuyển) -> kế toán duyệt & xác nhận chuyển
  if (daVaoKhoa) xuLy = `Đã vào khoá${khoa ? ` ${khoa}` : ""}: không hoàn học phí, chỉ trả lại giấy khám sức khoẻ`;
  else if (body.xu_ly_tien === "hoan") xuLy = "Chưa vào khoá: hoàn lại tiền cho học viên";
  else {
    den = await nguoiNhanHopLe(a.id, body.den_id);
    xuLy = `Chưa vào khoá: giữ tiền để chuyển cho ${tenHs(den)} — chờ kế toán duyệt chuyển học phí`;
  }

  await trongGiaoDich(async (tx, log) => {
    await new mssql.Request(tx)
      .input("id", mssql.Int, a.id)
      .input("ld", mssql.NVarChar(500), lyDo.slice(0, 500))
      .input("vk", mssql.Bit, daVaoKhoa ? 1 : 0)
      .input("cu", mssql.Int, rowNopKt(a, await getCauHinh()).so_tien)
      .input("den", mssql.Int, den ? den.id : null)
      .query(`UPDATE ${TABLE}
              SET trang_thai = '${TRANG_THAI.BO_HOC}', bo_hoc_at = GETDATE(), ly_do_bo_hoc = @ld,
                  bo_hoc_so_tien_cu = COALESCE(bo_hoc_so_tien_cu, @cu), bo_hoc_chuyen_den = @den,
                  da_vao_khoa = @vk, updated_at = GETDATE()
              WHERE id = @id`);
    await log(a.id, "bo_hoc", `Bỏ học: ${lyDo}. ${xuLy}`, nguoi);
  });
  return getById(a.id, { withAnh: true });
}

// ─── Nộp kế toán ─────────────────────────────────────
// Hồ sơ đủ điều kiện = đã duyệt (đã thu tiền), chưa gửi kế toán. Ngày đóng tiền = thời điểm duyệt.
const NOP_KT_COLUMNS = `id, ma_ho_so, ho_ten, CONVERT(varchar(19), thoi_gian_khai, 120) AS thoi_gian_khai, hang, loai_hinh, kham_suc_khoe, tong_thu, tien_duoc_chuyen, chiet_khau, gplx_hang, loai_dau_moi, ma_tinh_tien,
  can_bo_sung_sau, ly_do_bo_sung, trang_thai, nguoi_duyet, cccd, dien_thoai, dau_moi,
  ly_do_bo_hoc, bo_hoc_dot, bo_hoc_so_tien_cu, CONVERT(varchar(19), kt_bo_hoc_at, 120) AS kt_bo_hoc_at,
  CAST(CASE WHEN nop_kt_at IS NULL THEN 0 ELSE 1 END AS BIT) AS da_gui_kt,
  CONVERT(varchar(10), ngay_sinh, 23) AS ngay_sinh, gplx_so, CONVERT(varchar(10), gplx_ngay_cap, 23) AS gplx_ngay_cap, CONVERT(varchar(10), ngay_kham, 23) AS ngay_kham,
  CONVERT(varchar(19), duyet_at, 120) AS duyet_at`;

function rowNopKt(hs, cfg) {
  const daDuyet = DA_DUYET_XONG.includes(hs.trang_thai);
  const t = tinhPhaiThu(hs, cfg);
  const gGoc = giaHoSo(cfg, hs);
  const kGoc = khoanCua(gGoc, GIA_KEY[hs.loai_hinh]);
  if (gGoc?.chi_tiet?.kieu === KIEU_DAU_MOI && GIA_KEY[hs.loai_hinh]) kGoc.hoc_phi = hocPhiOto(gGoc.chi_tiet, GIA_KEY[hs.loai_hinh], hs);
  const giaGoc = kGoc.khong_co ? null : kGoc.bat.includes("hoc_phi") ? kGoc.hoc_phi : 0;
  const chietKhau = Number(hs.chiet_khau) || 0;
  const boHoc = hs.trang_thai === TRANG_THAI.BO_HOC;
  const tinh = t.tong === null ? null : Math.max(0, t.tong - (Number(hs.tien_duoc_chuyen) || 0) - chietKhau);
  // Bỏ học -> phải thu về 0 (báo cáo không cộng); số tiền cũ lưu ở bo_hoc_so_tien_cu
  const soTienThu = boHoc ? 0 : tinh;
  // Phải thu tách theo khoản (tổng = so_tien): tiền được chuyển + chiết khấu trừ vào học phí trước, rồi lần lượt các khoản sau
  let khoanTien = null;
  if (soTienThu !== null) {
    const goc = { hoc_phi: t.hocPhi || 0, phi_sk: t.phiKham || 0, phi_sh: t.phiSh || 0, phi_gplx: t.phiGplx || 0, phi_khac: t.phiKhac || 0 };
    let tru = boHoc ? Infinity : (Number(hs.tien_duoc_chuyen) || 0) + chietKhau;
    khoanTien = {};
    for (const k of KHOAN_THU) {
      const d = Math.min(goc[k], tru);
      khoanTien[k] = goc[k] - d;
      tru -= d;
    }
  }
  return {
    id: hs.id,
    ma_ho_so: hs.ma_ho_so,
    ho_ten: hs.ho_ten,
    ngay_sinh: hs.ngay_sinh,
    cccd: hs.cccd,
    dien_thoai: hs.dien_thoai,
    dau_moi: hs.dau_moi,
    hang: hs.hang,
    loai_hinh: hs.loai_hinh,
    kham_suc_khoe: hs.kham_suc_khoe,
    gplx_hang: hs.gplx_hang,
    gplx_so: hs.gplx_so,
    gplx_ngay_cap: hs.gplx_ngay_cap,
    ngay_kham: hs.ngay_kham,
    ngay_dong_tien: hs.duyet_at,
    nguoi_duyet: hs.nguoi_duyet,
    so_tien: soTienThu,
    // chi tiết để kế toán đối chiếu
    gia_goc: giaGoc,
    // ô tô theo mã: tiền tiếp sinh thu (TSHS + TSSK) — hiện ở đợt gửi lên kế toán / nộp KT
    la_oto_ma: gGoc?.chi_tiet?.kieu === KIEU_DAU_MOI,
    so_tien_ts: gGoc?.chi_tiet?.kieu === KIEU_DAU_MOI && khoanTien ? KHOAN_TS_OTO.reduce((t, k) => t + (khoanTien[k] || 0), 0) : null,
    // ô tô: học phí theo mã tính tiền (hạng + TT / LK / CBNV hoặc mã riêng) -> kế toán thu
    ma_tinh_tien: gGoc?.chi_tiet?.kieu === KIEU_DAU_MOI && GIA_KEY[hs.loai_hinh] ? maHieuLucOto(gGoc.chi_tiet, GIA_KEY[hs.loai_hinh], hs) : null,
    giam_tru: giaGoc !== null && t.hocPhi !== null && soTien(hs.tong_thu) === null ? giaGoc - t.hocPhi : 0,
    phi_kham: t.phiKham,
    phi_sh: t.phiSh,
    phi_gplx: t.phiGplx,
    phi_khac: t.phiKhac,
    khoan_tien: khoanTien,
    duoc_chuyen: Number(hs.tien_duoc_chuyen) || 0,
    chiet_khau: chietKhau,
    nhap_tay: soTien(hs.tong_thu),
    da_duyet: daDuyet || boHoc,
    bo_hoc: boHoc,
    ly_do_bo_hoc: boHoc ? hs.ly_do_bo_hoc || "" : null,
    kt_bo_hoc_at: hs.kt_bo_hoc_at || null,
    bo_hoc_so_tien_cu: boHoc ? hs.bo_hoc_so_tien_cu ?? tinh : null,
    // hợp lệ: đã duyệt, hồ sơ đầy đủ (không duyệt có điều kiện) và đã có số tiền; bỏ học -> chỉ báo kế toán
    hop_le: boHoc || (daDuyet && !hs.can_bo_sung_sau && soTienThu !== null),
    ly_do: boHoc ? null : !daDuyet
      ? "Hồ sơ chưa được duyệt — chỉ gửi khi đã tích chọn tay"
      : hs.can_bo_sung_sau ? `Cần bổ sung${hs.ly_do_bo_sung ? `: ${hs.ly_do_bo_sung}` : ""}` : soTienThu === null ? "Chưa có giá" : null,
  };
}

/** Dòng gửi kế toán: HV bỏ học đã gửi KT đợt trước -> chỉ báo bỏ học, tiền đã nằm ở đợt trước (không cộng lại) */
function rowGuiKt(hs, cfg) {
  const x = rowNopKt(hs, cfg);
  return x.bo_hoc && hs.da_gui_kt ? { ...x, da_gui_truoc: true } : x;
}

// Có thể gửi kế toán: chưa gửi, chưa bỏ học
const NOP_KT_TRANG_THAI = [TRANG_THAI.CHO_DUYET, TRANG_THAI.CAN_BO_SUNG, TRANG_THAI.DA_DUYET, TRANG_THAI.DA_IN];

/**
 * Danh sách chờ gửi kế toán = hồ sơ ĐÃ DUYỆT trong khoảng ngày duyệt (mặc định 7 ngày)
 * + các hồ sơ NV tích chọn tay (ids) — kể cả chưa duyệt.
 */
async function danhSachNopKeToan(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const req = pool.request();
  const tu = toIsoDate(query.tu_ngay) || todayStr(-6);
  const den = toIsoDate(query.den_ngay) || todayStr();
  req.input("tu", mssql.VarChar(10), tu).input("den", mssql.VarChar(10), den);
  const daDuyetTrongKy = `(trang_thai IN ('${TRANG_THAI.DA_DUYET}', '${TRANG_THAI.DA_IN}')
    AND duyet_at >= CONVERT(date, @tu, 23) AND duyet_at < DATEADD(day, 1, CONVERT(date, @den, 23)))`;
  const ids = String(query.ids || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const chonTay = ids.length
    ? ` OR (id IN (${ids.join(",")}) AND trang_thai IN (${NOP_KT_TRANG_THAI.map((t) => `'${t}'`).join(",")}))`
    : "";
  // HV bỏ học (bỏ học trong kỳ hoặc tích tay) chưa báo kế toán — kể cả đã gửi KT trước đó
  const boHocCho = `(trang_thai = '${TRANG_THAI.BO_HOC}' AND bo_hoc_dot IS NULL AND duyet_at IS NOT NULL
    AND ((bo_hoc_at >= CONVERT(date, @tu, 23) AND bo_hoc_at < DATEADD(day, 1, CONVERT(date, @den, 23)))${ids.length ? ` OR id IN (${ids.join(",")})` : ""}))`;
  const where = [`((nop_kt_at IS NULL AND (${daDuyetTrongKy}${chonTay})) OR ${boHocCho})`];
  if (locLoaiTs(query.loai)) where.push(locLoaiTs(query.loai));
  const [r, cfg] = await Promise.all([
    req.query(`SELECT ${NOP_KT_COLUMNS} FROM ${TS_TABLE} WITH (NOLOCK) WHERE ${where.join(" AND ")} ORDER BY CASE WHEN duyet_at IS NULL THEN 1 ELSE 0 END, duyet_at, id`),
    getCauHinh(),
  ]);
  const data = r.recordset.map((hs) => rowGuiKt(hs, cfg));
  return {
    data,
    tong_hv: data.length,
    tong_tien: data.reduce((s, x) => s + (x.so_tien || 0), 0),
    so_hop_le: data.filter((x) => x.hop_le).length,
    tu_ngay: tu,
    den_ngay: den,
  };
}

/**
 * Gửi các hồ sơ đã chọn lên kế toán -> tạo 1 đợt, trả về đợt + danh sách để in biên bản.
 * opts.nguon = "dao_tao": Đào tạo gửi (nhập DS hàng loạt ở Vào khóa) — mã đợt "DT...", tự bỏ qua hồ sơ đã gửi / bỏ học.
 */
async function nopKeToan(body = {}, nguoi, opts = {}) {
  await ensureTables();
  const daoTao = opts.nguon === "dao_tao";
  let ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Number.isInteger))];
  if (!ids.length) throw httpError(400, "Chưa chọn học viên nào để gửi");
  const ghiChu = String(body.ghi_chu || "").trim().slice(0, 1000) || null;
  const pool = await connectSQL();
  const cfg = await getCauHinh();

  const r = await pool.request().query(`SELECT ${NOP_KT_COLUMNS}, nop_kt_at FROM ${daoTao ? DT_TABLE : TS_TABLE} WHERE id IN (${ids.join(",")})`);
  const byId = new Map(r.recordset.map((x) => [x.id, x]));
  let boQua = 0;
  if (daoTao) {
    // Hồ sơ gộp vào hồ sơ cũ có thể đã được Tiếp sinh gửi KT trước đó -> bỏ qua, không báo lỗi
    const conLai = ids.filter((id) => { const hs = byId.get(id); return hs && !hs.nop_kt_at && NOP_KT_TRANG_THAI.includes(hs.trang_thai); });
    boQua = ids.length - conLai.length;
    ids = conLai;
    if (!ids.length) return { dot: null, data: [], bo_qua: boQua };
  }
  const loi = [];
  for (const id of ids) {
    const hs = byId.get(id);
    if (!hs) loi.push(`#${id}: không tồn tại`);
    else if (hs.trang_thai === TRANG_THAI.BO_HOC) {
      if (hs.bo_hoc_dot) loi.push(`${tenHs(hs)}: đã báo bỏ học cho kế toán trước đó`);
    } else if (hs.nop_kt_at) loi.push(`${tenHs(hs)}: đã gửi kế toán trước đó`);
    else if (!NOP_KT_TRANG_THAI.includes(hs.trang_thai)) loi.push(`${tenHs(hs)}: trạng thái không hợp lệ`);
  }
  if (loi.length) throw httpError(400, `Không gửi được: ${loi.slice(0, 5).join("; ")}${loi.length > 5 ? "…" : ""}`);

  const rows = ids.map((id) => rowGuiKt(byId.get(id), cfg));
  const tongTien = rows.reduce((s, x) => s + (x.so_tien || 0), 0);

  const dot = await trongGiaoDich(async (tx, log) => {
    const ins = await new mssql.Request(tx)
      .input("ng", mssql.NVarChar(255), nguoi || null)
      .input("gc", mssql.NVarChar(1000), ghiChu)
      .input("so", mssql.Int, rows.length)
      .input("tien", mssql.BigInt, tongTien)
      .input("tu", mssql.VarChar(10), toIsoDate(body.tu_ngay))
      .input("den", mssql.VarChar(10), toIsoDate(body.den_ngay))
      .input("nguon", mssql.VarChar(20), daoTao ? "dao_tao" : "tiep_sinh")
      .query(`INSERT INTO ${NOP_KT_TABLE}(nguoi, ghi_chu, so_hv, tong_tien, tu_ngay, den_ngay, nguon)
              OUTPUT INSERTED.id, CONVERT(varchar(19), INSERTED.created_at, 120) AS created_at
              VALUES (@ng, @gc, @so, @tien, CONVERT(date, @tu, 23), CONVERT(date, @den, 23), @nguon)`);
    const d = ins.recordset[0];
    const ma = await new mssql.Request(tx).input("id", mssql.Int, d.id).input("tien_to", mssql.VarChar(2), daoTao ? "DT" : "TS").query(`
      -- Mã đợt: TS (Tiếp sinh gửi) / DT (Đào tạo gửi) + yyMMddHHmmss lúc gửi (trùng giây thì thêm -2, -3...)
      DECLARE @ma VARCHAR(30) = (SELECT CONCAT(@tien_to, FORMAT(created_at, 'yyMMddHHmmss')) FROM ${NOP_KT_TABLE} WHERE id = @id);
      DECLARE @trung INT = (SELECT COUNT(*) FROM ${NOP_KT_TABLE} WHERE id <> @id AND (ma_dot = @ma OR ma_dot LIKE @ma + '-%'));
      UPDATE ${NOP_KT_TABLE} SET ma_dot = CASE WHEN @trung > 0 THEN CONCAT(@ma, '-', @trung + 1) ELSE @ma END
      OUTPUT INSERTED.ma_dot WHERE id = @id`);
    d.ma_dot = ma.recordset[0]?.ma_dot;
    for (const x of rows) {
      if (x.bo_hoc) {
        // Báo bỏ học: chưa gửi KT thì chốt luôn số tiền như hồ sơ thường
        const up = await new mssql.Request(tx)
          .input("id", mssql.Int, x.id)
          .input("dot", mssql.Int, d.id)
          .input("tien", mssql.Int, x.so_tien)
          .input("cu", mssql.Int, x.bo_hoc_so_tien_cu)
          .query(`UPDATE ${TABLE} SET bo_hoc_dot = @dot, bo_hoc_so_tien_cu = COALESCE(bo_hoc_so_tien_cu, @cu),
                    nop_kt_dot = COALESCE(nop_kt_dot, @dot),
                    nop_kt_so_tien = CASE WHEN nop_kt_at IS NULL THEN @tien ELSE nop_kt_so_tien END,
                    nop_kt_at = COALESCE(nop_kt_at, GETDATE()), updated_at = GETDATE()
                  WHERE id = @id AND bo_hoc_dot IS NULL`);
        if (!up.rowsAffected[0]) throw httpError(409, `${tenHs(x)} vừa được báo bỏ học bởi người khác`);
        await log(x.id, "nop_ke_toan", `Báo kế toán học viên bỏ học (đợt #${d.id}): ${x.ly_do_bo_hoc || ""}`, nguoi);
        continue;
      }
      const up = await new mssql.Request(tx)
        .input("id", mssql.Int, x.id)
        .input("dot", mssql.Int, d.id)
        .input("tien", mssql.Int, x.so_tien)
        .query(`UPDATE ${TABLE} SET nop_kt_at = GETDATE(), nop_kt_dot = @dot, nop_kt_so_tien = @tien, updated_at = GETDATE()
                WHERE id = @id AND nop_kt_at IS NULL`);
      if (!up.rowsAffected[0]) throw httpError(409, `${tenHs(x)} vừa được gửi kế toán bởi người khác`);
      await log(x.id, "nop_ke_toan", `${daoTao ? "Đào tạo gửi" : "Gửi"} dữ liệu lên kế toán (đợt ${d.ma_dot || `#${d.id}`})${ghiChu ? ` — ${ghiChu}` : ""}`, nguoi, { soTien: x.so_tien });
    }
    return d;
  });

  return { dot: { id: dot.id, ma_dot: dot.ma_dot, nguon: daoTao ? "dao_tao" : "tiep_sinh", created_at: dot.created_at, nguoi, ghi_chu: ghiChu, so_hv: rows.length, tong_tien: tongTien }, data: rows, bo_qua: boQua };
}

// ─── Hồ sơ đã xoá ─────────────────────────────────────
async function danhSachDaXoa(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const ky = Math.min(366, Math.max(1, parseInt(query.ky, 10) || 30));
  const r = await pool.request().input("ky", mssql.Int, ky).query(`
    SELECT TOP 500 id, ho_so_id, ma_ho_so, ho_ten, cccd, dien_thoai, loai_hinh, trang_thai, nguoi_xoa,
      CONVERT(varchar(19), thoi_gian_khai, 120) AS thoi_gian_khai,
      CONVERT(varchar(19), xoa_at, 120) AS xoa_at
    FROM ${XOA_TABLE} WITH (NOLOCK)
    WHERE xoa_at >= DATEADD(day, 1 - @ky, CAST(GETDATE() AS DATE))${locLoaiXoa(query.loai) ? ` AND ${locLoaiXoa(query.loai)}` : ""}
    ORDER BY xoa_at DESC`);
  return r.recordset;
}

// ─── Đầu mối tuyển sinh chuẩn ─────────────────────────────────────
/** NV tiếp sinh nhập/chỉnh đầu mối -> ghi nhớ để gợi ý (đếm số lần dùng) */
async function ghiNhoDauMoi(pool, ten) {
  const v = String(ten || "").trim().replace(/\s+/g, " ").slice(0, 255);
  if (!v) return;
  await pool
    .request()
    .input("ten", mssql.NVarChar(255), v)
    .query(`MERGE ${DAU_MOI_TABLE} t USING (SELECT @ten AS ten) s ON t.ten = s.ten
            WHEN MATCHED THEN UPDATE SET so_lan = t.so_lan + 1, updated_at = GETDATE()
            WHEN NOT MATCHED THEN INSERT (ten, so_lan) VALUES (@ten, 1);`)
    .catch((err) => console.error("[tiepSinh] dau moi:", err.message));
}

async function danhSachDauMoi() {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().query(`SELECT ten, so_lan FROM ${DAU_MOI_TABLE} ORDER BY so_lan DESC, ten`);
  return r.recordset;
}

/** Xoá 1 đầu mối khỏi danh sách gợi ý (nhập nhầm) */
async function xoaDauMoi(ten) {
  await ensureTables();
  if (String(ten || "").trim() === DAU_MOI_MAC_DINH) throw httpError(400, "Không xoá được đầu mối mặc định");
  const pool = await connectSQL();
  await pool.request().input("ten", mssql.NVarChar(255), String(ten || "").trim())
    .query(`DELETE FROM ${DAU_MOI_TABLE} WHERE ten = @ten`);
  return danhSachDauMoi();
}

// ─── Cấu hình ─────────────────────────────────────
const CFG_KEYS = [
  "google_form_url", "spreadsheet_id", "gid", "dia_diem_hoc_mac_dinh", "apps_script_url", "apps_script_key",
  // Form / Sheet riêng cho học viên ô tô tự khai
  "google_form_url_oto", "spreadsheet_id_oto", "gid_oto", "apps_script_url_oto", "apps_script_key_oto",
];

async function getCauHinh() {
  await ensureTables();
  const pool = await connectSQL();
  const r = await pool.request().query(`SELECT khoa, gia_tri FROM ${CFG_TABLE}`);
  const cfg = Object.fromEntries(CFG_KEYS.map((k) => [k, ""]));
  for (const row of r.recordset) if (CFG_KEYS.includes(row.khoa)) cfg[row.khoa] = row.gia_tri || "";
  // Bảng giá do Kế toán cài đặt: gia_* = biểu giá đang áp dụng hôm nay; bang_gia = mọi biểu giá (tính theo ngày khai hồ sơ)
  const tatCa = await docBangGia(pool);
  cfg.bang_gia = tatCa.filter((b) => !b.dau_moi);
  cfg.bang_gia_ctv = {};
  for (const b of tatCa) if (b.dau_moi) (cfg.bang_gia_ctv[b.dau_moi] ||= []).push(b);
  const homNay = { ...giaTheoNgay(cfg, todayStr(), "oto"), ...giaTheoNgay(cfg, todayStr(), "moto") }; // phí khám: theo mô tô
  for (const k of GIA_COLS) cfg[k] = homNay[k] === null || homNay[k] === undefined ? "" : String(homNay[k]);
  return cfg;
}

async function docBangGia(pool) {
  const r = await pool.request().query(`
    SELECT id, loai, dau_moi, CONVERT(varchar(10), tu_ngay, 23) AS tu_ngay, CONVERT(varchar(10), den_ngay, 23) AS den_ngay, ${GIA_COLS.join(", ")}, chi_tiet,
      ghi_chu, nguoi_tao, CONVERT(varchar(19), created_at, 120) AS created_at, nguoi_sua, CONVERT(varchar(19), updated_at, 120) AS updated_at
    FROM ${BANG_GIA_TABLE} ORDER BY loai, tu_ngay, id`);
  return r.recordset.map((b) => ({ ...b, chi_tiet: chiTietBangGia(b) }));
}

// ─── Bảng giá (chỉ Phòng Kế toán cài đặt) ─────────────────────
const congNgay = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const ngayVn = (iso) => (iso ? iso.split("-").reverse().join("/") : "");
const tienVn = (n) => (n === null || n === undefined ? "trống" : `${Number(n).toLocaleString("vi-VN")}đ`);
const thoiGianBg = (b) => `${ngayVn(b.tu_ngay)} → ${b.den_ngay ? ngayVn(b.den_ngay) : "chưa có thời hạn"}`;

const chonLoai = (v) => {
  if (!GIA_THEO_LOAI[v]) throw httpError(400, "Loại bảng giá không hợp lệ (mô tô / ô tô)");
  return v;
};

/** Đọc body: các khoản bật + giá từng khoản theo hạng (+ giảm trừ GPLX với mô tô) */
function docGiaBody(body = {}, loai = "moto", cu = null) {
  const so = (v, ten) => {
    if (v === null || v === undefined || v === "") return null;
    const n = soTien(v);
    if (n === null || !Number.isFinite(n) || n > 2000000000) throw httpError(400, `Số tiền không hợp lệ: ${ten}`);
    return n;
  };
  // Ô tô theo đầu mối: body.dong = { gia_b2: { TT, LK, CBNV }, ... }, body.phi_hs, body.phi_sk, body.ghi_chu_dong = { "gia_b2_TT": "...", HS, SK }
  if (loai === "oto" && (body.kieu === KIEU_DAU_MOI || (body.kieu === undefined && cu?.kieu === KIEU_DAU_MOI))) {
    const phiHs = body.phi_hs !== undefined ? so(body.phi_hs, "TS · Phí hồ sơ") : cu?.phi_hs ?? null;
    const phiSk = body.phi_sk !== undefined ? so(body.phi_sk, "TS · Phí sức khoẻ") : cu?.phi_sk ?? null;
    const hang = {};
    for (const h of HANG_THEO_LOAI.oto) {
      const vao = body.dong?.[h] || {};
      const lay = (ldm) => (vao[ldm] !== undefined ? so(vao[ldm], `${MA_HANG_OTO[h]}${ldm}`) : cu?.hang?.[h]?.[cotHocPhi(ldm)] ?? null);
      hang[h] = {
        hoc_phi: lay("TT"), hoc_phi_lk: lay("LK"), hoc_phi_cbnv: lay("CBNV"),
        phi_sk: phiSk, phi_sh: null, phi_gplx: null, phi_khac: phiHs,
      };
    }
    if (!HANG_THEO_LOAI.oto.some((h) => LOAI_DAU_MOI.some((l) => hang[h][cotHocPhi(l)] !== null))) throw httpError(400, "Chưa nhập học phí nào");
    // dòng thêm: mã tính tiền riêng = hạng + loại tự đặt (vd C1 + KM = C1KM), học phí riêng
    const vaoThem = body.dong_them !== undefined ? body.dong_them : cu?.dong_them || [];
    const dongThem = [];
    for (const [i, d] of (Array.isArray(vaoThem) ? vaoThem : []).entries()) {
      const loaiDong = String(d?.loai || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 15);
      if (!loaiDong && (d?.hoc_phi === null || d?.hoc_phi === undefined || d?.hoc_phi === "")) continue; // dòng trống
      if (!HANG_THEO_LOAI.oto.includes(d?.hang)) throw httpError(400, `Dòng thêm ${i + 1}: chọn hạng`);
      if (!loaiDong) throw httpError(400, `Dòng thêm ${i + 1}: nhập loại (chữ / số, vd KM)`);
      if (LOAI_DAU_MOI.includes(loaiDong)) throw httpError(400, `Dòng thêm ${i + 1}: loại ${loaiDong} đã có sẵn — đặt tên khác`);
      const ma = maDongThem({ hang: d.hang, loai: loaiDong });
      if (dongThem.some((x) => maDongThem(x) === ma)) throw httpError(400, `Trùng mã tính tiền ${ma}`);
      dongThem.push({ hang: d.hang, loai: loaiDong, hoc_phi: so(d.hoc_phi, ma), ghi_chu: String(d.ghi_chu || "").trim().slice(0, 200) || null });
    }
    const gc = body.ghi_chu_dong !== undefined ? body.ghi_chu_dong : cu?.ghi_chu_dong || {};
    const ghiChuDong = Object.fromEntries(Object.entries(gc || {})
      .map(([k, v]) => [String(k).slice(0, 30), String(v ?? "").trim().slice(0, 200)]).filter(([, v]) => v));
    return { kieu: KIEU_DAU_MOI, khoan: ["hoc_phi", "phi_sk", "phi_khac"], hang, dong_them: dongThem, phi_hs: phiHs, phi_sk: phiSk, ghi_chu_dong: ghiChuDong, giam_tru_gplx: null };
  }
  const khoan = Array.isArray(body.khoan) ? KHOAN_THU.filter((k) => body.khoan.includes(k)) : cu?.khoan || ["hoc_phi", "phi_sk"];
  if (!khoan.length) throw httpError(400, "Phải bật ít nhất 1 khoản thu");
  const hang = {};
  for (const h of HANG_THEO_LOAI[loai]) {
    const vao = body.hang?.[h];
    hang[h] = Object.fromEntries(KHOAN_THU.map((k) => [k, vao && vao[k] !== undefined ? so(vao[k], `${TEN_HANG_GIA[h]} · ${TEN_KHOAN[k]}`) : cu?.hang?.[h]?.[k] ?? null]));
  }
  if (!HANG_THEO_LOAI[loai].some((h) => khoan.some((k) => hang[h][k] !== null))) throw httpError(400, "Chưa nhập giá nào");
  const giamTru = loai === "moto"
    ? body.giam_tru_gplx !== undefined ? so(body.giam_tru_gplx, "Giảm trừ GPLX") : cu?.giam_tru_gplx ?? null
    : null;
  return { khoan, hang, giam_tru_gplx: giamTru };
}

/** Giá trị ghi vào cột: chi_tiet (JSON) + cột cũ gia_* = học phí, phi_kham_suc_khoe = phí SK hạng đầu (tương thích) */
function cotBangGia(ct, loai) {
  const cot = Object.fromEntries(GIA_COLS.map((k) => [k, null]));
  for (const h of HANG_THEO_LOAI[loai]) cot[h] = ct.khoan.includes("hoc_phi") ? ct.hang[h].hoc_phi : null;
  cot.phi_kham_suc_khoe = ct.khoan.includes("phi_sk") ? HANG_THEO_LOAI[loai].map((h) => ct.hang[h].phi_sk).find((v) => v !== null) ?? null : null;
  cot.giam_tru_gplx = ct.giam_tru_gplx;
  return cot;
}

/** Mô tả 1 biểu giá: "A1 = 800.000đ (Học phí 620.000đ + Phí SK 180.000đ); ..." */
function moTaBangGia(b) {
  const ct = b.chi_tiet;
  if (ct?.kieu === KIEU_DAU_MOI) {
    const phan = [];
    for (const h of HANG_THEO_LOAI.oto) {
      for (const l of LOAI_DAU_MOI) phan.push(`${MA_HANG_OTO[h]}${l} ${ct.hang?.[h]?.[cotHocPhi(l)] === null || ct.hang?.[h]?.[cotHocPhi(l)] === undefined ? "chưa có giá" : tienVn(ct.hang[h][cotHocPhi(l)])}`);
    }
    for (const d of ct.dong_them || []) phan.push(`${maDongThem(d)} ${d.hoc_phi === null ? "chưa có giá" : tienVn(d.hoc_phi)}`);
    phan.push(`TSHS ${tienVn(ct.phi_hs || 0)}`, `TSSK ${tienVn(ct.phi_sk || 0)}`);
    return phan.join("; ");
  }
  const phan = HANG_THEO_LOAI[b.loai].map((h) => {
    const k = khoanCua({ chi_tiet: ct }, h);
    if (k.hoc_phi === null && ct.khoan.includes("hoc_phi")) return `${TEN_HANG_GIA[h]}: chưa có giá`;
    const ds = ct.khoan.map((x) => `${TEN_KHOAN[x]} ${tienVn(k[x] || 0)}`);
    return `${TEN_HANG_GIA[h]} = ${tienVn(ct.khoan.reduce((s, x) => s + (k[x] || 0), 0))} (${ds.join(" + ")})`;
  });
  if (b.loai === "moto" && ct.giam_tru_gplx) phan.push(`Giảm trừ GPLX ${tienVn(ct.giam_tru_gplx)}`);
  return phan.join("; ");
}

/** So sánh 2 biểu giá -> danh sách thay đổi (dòng chữ) */
function soSanhBangGia(cu, moi) {
  const ds = [];
  if (cu.tu_ngay !== moi.tu_ngay || cu.den_ngay !== moi.den_ngay) ds.push(`Thời gian: ${thoiGianBg(cu)} ⇒ ${thoiGianBg(moi)}`);
  const bat = moi.chi_tiet.khoan.filter((k) => !cu.chi_tiet.khoan.includes(k));
  const tat = cu.chi_tiet.khoan.filter((k) => !moi.chi_tiet.khoan.includes(k));
  if (bat.length) ds.push(`Bật khoản thu: ${bat.map((k) => TEN_KHOAN[k]).join(", ")}`);
  if (tat.length) ds.push(`Tắt khoản thu: ${tat.map((k) => TEN_KHOAN[k]).join(", ")}`);
  if (moi.chi_tiet.kieu === KIEU_DAU_MOI || cu.chi_tiet.kieu === KIEU_DAU_MOI) {
    // bảng giá ô tô theo đầu mối: so từng mã tính tiền
    for (const h of HANG_THEO_LOAI.oto) {
      for (const l of LOAI_DAU_MOI) {
        const a = cu.chi_tiet.hang?.[h]?.[cotHocPhi(l)] ?? null;
        const b = moi.chi_tiet.hang?.[h]?.[cotHocPhi(l)] ?? null;
        if (a !== b) ds.push(`${MA_HANG_OTO[h]}${l}: ${tienVn(a)} → ${tienVn(b)}`);
      }
    }
    for (const [k, ma] of [["phi_hs", "TSHS"], ["phi_sk", "TSSK"]]) {
      if ((cu.chi_tiet[k] ?? null) !== (moi.chi_tiet[k] ?? null)) ds.push(`${ma}: ${tienVn(cu.chi_tiet[k])} → ${tienVn(moi.chi_tiet[k])}`);
    }
    const tenDong = (d) => maDongThem(d);
    const cuThem = new Map((cu.chi_tiet.dong_them || []).map((d) => [tenDong(d), d]));
    const moiThem = new Map((moi.chi_tiet.dong_them || []).map((d) => [tenDong(d), d]));
    for (const [t, d] of moiThem) {
      if (!cuThem.has(t)) ds.push(`Thêm dòng ${t}: ${tienVn(d.hoc_phi)}`);
      else if ((cuThem.get(t).hoc_phi ?? null) !== (d.hoc_phi ?? null)) ds.push(`${t}: ${tienVn(cuThem.get(t).hoc_phi)} → ${tienVn(d.hoc_phi)}`);
    }
    for (const t of cuThem.keys()) if (!moiThem.has(t)) ds.push(`Xoá dòng ${t}`);
    if (JSON.stringify(cu.chi_tiet.ghi_chu_dong || {}) !== JSON.stringify(moi.chi_tiet.ghi_chu_dong || {})) ds.push("Sửa ghi chú từng dòng");
  } else {
    for (const h of HANG_THEO_LOAI[moi.loai]) {
      for (const k of KHOAN_THU) {
        const a = cu.chi_tiet.hang?.[h]?.[k] ?? null;
        const b = moi.chi_tiet.hang?.[h]?.[k] ?? null;
        if (a !== b) ds.push(`${TEN_HANG_GIA[h]} · ${TEN_KHOAN[k]}: ${tienVn(a)} → ${tienVn(b)}`);
      }
    }
  }
  if ((cu.chi_tiet.giam_tru_gplx ?? null) !== (moi.chi_tiet.giam_tru_gplx ?? null)) {
    ds.push(`Giảm trừ GPLX: ${tienVn(cu.chi_tiet.giam_tru_gplx)} → ${tienVn(moi.chi_tiet.giam_tru_gplx)}`);
  }
  if ((cu.ghi_chu || "") !== (moi.ghi_chu || "")) ds.push(`Ghi chú: "${cu.ghi_chu || ""}" → "${moi.ghi_chu || ""}"`);
  return ds;
}

async function ghiLichSuGia(tx, { bangGiaId, loai, dauMoi = null, hanhDong, noiDung, nguoi }) {
  await new mssql.Request(tx).input("bg", mssql.Int, bangGiaId).input("loai", mssql.VarChar(10), loai).input("hd", mssql.VarChar(20), hanhDong)
    .input("nd", mssql.NVarChar(mssql.MAX), noiDung).input("ng", mssql.NVarChar(255), nguoi || null).input("dm", mssql.NVarChar(255), dauMoi || null)
    .query(`INSERT INTO ${LS_BANG_GIA_TABLE} (bang_gia_id, loai, dau_moi, hanh_dong, noi_dung, nguoi) VALUES (@bg, @loai, @dm, @hd, @nd, @ng)`);
}

async function luuCotBangGia(tx, id, ct, loai, { tu, den, ghiChu, nguoi, moi = false, dauMoi = null }) {
  const cot = cotBangGia(ct, loai);
  const req = new mssql.Request(tx).input("tu", mssql.VarChar(10), tu).input("den", mssql.VarChar(10), den).input("loai", mssql.VarChar(10), loai)
    .input("ct", mssql.NVarChar(mssql.MAX), JSON.stringify(ct)).input("gc", mssql.NVarChar(500), ghiChu).input("ng", mssql.NVarChar(255), nguoi);
  GIA_COLS.forEach((k) => req.input(k, mssql.Int, cot[k]));
  if (moi) {
    const r = await req.input("dm", mssql.NVarChar(255), dauMoi || null).query(`INSERT INTO ${BANG_GIA_TABLE} (loai, dau_moi, tu_ngay, den_ngay, ${GIA_COLS.join(", ")}, chi_tiet, ghi_chu, nguoi_tao)
      OUTPUT INSERTED.id VALUES (@loai, @dm, CONVERT(date, @tu, 23), CONVERT(date, @den, 23), ${GIA_COLS.map((k) => `@${k}`).join(", ")}, @ct, @gc, @ng)`);
    return r.recordset[0].id;
  }
  await req.input("id", mssql.Int, id).query(`UPDATE ${BANG_GIA_TABLE} SET tu_ngay = CONVERT(date, @tu, 23), den_ngay = CONVERT(date, @den, 23),
    ${GIA_COLS.map((k) => `${k} = @${k}`).join(", ")}, chi_tiet = @ct, ghi_chu = @gc, nguoi_sua = @ng, updated_at = GETDATE() WHERE id = @id`);
  return id;
}

async function datNgayKetThuc(tx, b, den, nguoi, lyDo) {
  await new mssql.Request(tx).input("id", mssql.Int, b.id).input("kt", mssql.VarChar(10), den).input("ng", mssql.NVarChar(255), nguoi)
    .query(`UPDATE ${BANG_GIA_TABLE} SET den_ngay = CONVERT(date, @kt, 23), nguoi_sua = @ng, updated_at = GETDATE() WHERE id = @id`);
  await ghiLichSuGia(tx, {
    bangGiaId: b.id, loai: b.loai, dauMoi: b.dau_moi, hanhDong: "ket_thuc", nguoi,
    noiDung: `${lyDo}: bảng giá ${thoiGianBg(b)} ⇒ ${thoiGianBg({ ...b, den_ngay: den })}`,
  });
}

/** Tên CTV từ query/body ("" / không có = bảng giá chung) */
const dmGia = (v) => String(v || "").trim() || null;
const cungBo = (dm) => (b) => (b.dau_moi || null) === dm;
/** "mô tô" / "mô tô của CTV X" */
const tenBoGia = (loai, dm) => `${LOAI_GIA[loai]}${dm ? ` của CTV ${dm}` : ""}`;

/** Bảng giá chung (không truyền dau_moi) hoặc bảng giá riêng của 1 CTV (dau_moi = tên CTV) */
async function danhSachBangGia(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const all = await docBangGia(pool);
  const dm = dmGia(query.dau_moi);
  const bo = all.filter(cungBo(dm));
  // CTV nào đã có bảng giá riêng (mô tô / ô tô) -> đánh dấu ở danh sách CTV
  const ctvCoGia = {};
  for (const b of all) if (b.dau_moi) (ctvCoGia[b.dau_moi] ||= {})[b.loai] = ((ctvCoGia[b.dau_moi] || {})[b.loai] || 0) + 1;
  return { data: query.loai ? bo.filter((b) => b.loai === query.loai) : bo, hom_nay: todayStr(), ctv_co_gia: ctvCoGia };
}

/** Lịch sử thay đổi cài đặt bảng giá (mới nhất trước) */
async function lichSuBangGia(query = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const req = pool.request();
  const where = [];
  if (query.loai) {
    req.input("loai", mssql.VarChar(10), chonLoai(query.loai));
    where.push("loai = @loai");
  }
  const dm = dmGia(query.dau_moi);
  if (dm) {
    req.input("dm", mssql.NVarChar(255), dm);
    where.push("dau_moi = @dm");
  } else where.push("dau_moi IS NULL");
  const r = await req.query(`SELECT TOP 500 id, bang_gia_id, loai, hanh_dong, noi_dung, nguoi, CONVERT(varchar(19), created_at, 120) AS created_at
    FROM ${LS_BANG_GIA_TABLE} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC`);
  return { data: r.recordset };
}

/**
 * Thêm biểu giá mới: kết thúc biểu giá hiện tại (mới nhất) vào ngày ket_thuc_cu -> biểu giá mới áp dụng từ ngày kế tiếp.
 * Chưa có biểu giá nào -> nhập tu_ngay. den_ngay để trống = chưa có thời hạn.
 */
async function themBangGia(body = {}, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const loai = chonLoai(body.loai || "moto");
  const dm = dmGia(body.dau_moi);
  if (dm) {
    const co = await pool.request().input("ten", mssql.NVarChar(255), dm).query(`SELECT 1 AS x FROM ${DAU_MOI_TABLE} WHERE ten = @ten`);
    if (!co.recordset.length) throw httpError(404, `Không tìm thấy CTV ${dm}`);
  }
  const list = (await docBangGia(pool)).filter((b) => b.loai === loai && cungBo(dm)(b));
  const cuoi = list[list.length - 1] || null;
  let tu;
  let ketThucCu = null;
  if (!cuoi) {
    tu = toIsoDate(body.tu_ngay);
    if (!tu) throw httpError(400, `Chọn ngày bắt đầu áp dụng bảng giá ${tenBoGia(loai, dm)}`);
  } else {
    ketThucCu = toIsoDate(body.ket_thuc_cu) || cuoi.den_ngay;
    if (!ketThucCu) throw httpError(400, `Chọn ngày kết thúc của bảng giá ${tenBoGia(loai, dm)} hiện tại`);
    if (ketThucCu < cuoi.tu_ngay) throw httpError(400, `Ngày kết thúc bảng giá ${tenBoGia(loai, dm)} hiện tại phải từ ${ngayVn(cuoi.tu_ngay)} trở đi`);
    tu = congNgay(ketThucCu, 1);
  }
  const den = toIsoDate(body.den_ngay) || null;
  if (den && den < tu) throw httpError(400, `Ngày kết thúc phải từ ${ngayVn(tu)} trở đi`);
  const ct = docGiaBody(body, loai);
  const ghiChu = String(body.ghi_chu || "").trim().slice(0, 500) || null;
  await trongGiaoDich(async (tx) => {
    if (cuoi && cuoi.den_ngay !== ketThucCu) await datNgayKetThuc(tx, cuoi, ketThucCu, nguoi, "Kết thúc khi thêm bảng giá mới");
    const id = await luuCotBangGia(tx, null, ct, loai, { tu, den, ghiChu, nguoi, moi: true, dauMoi: dm });
    await ghiLichSuGia(tx, {
      bangGiaId: id, loai, dauMoi: dm, hanhDong: "them", nguoi,
      noiDung: `Thêm bảng giá ${tenBoGia(loai, dm)} ${thoiGianBg({ tu_ngay: tu, den_ngay: den })}. ${moTaBangGia({ loai, chi_tiet: ct })}${ghiChu ? `. Ghi chú: ${ghiChu}` : ""}`,
    });
  });
  return danhSachBangGia({ loai, dau_moi: dm });
}

/** Sửa giá / khoản thu / ghi chú; thời gian chỉ sửa được ở biểu giá mới nhất (giữ liền mạch với biểu giá trước) */
async function suaBangGia(id, body = {}, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const all = await docBangGia(pool);
  const goc = all.find((b) => b.id === Number(id));
  if (!goc) throw httpError(404, "Không tìm thấy bảng giá");
  const { loai } = goc;
  const dm = goc.dau_moi || null;
  const list = all.filter((b) => b.loai === loai && cungBo(dm)(b));
  const i = list.findIndex((b) => b.id === Number(id));
  const bg = list[i];
  const laCuoi = i === list.length - 1;
  const truoc = list[i - 1] || null;
  const tu = body.tu_ngay !== undefined ? toIsoDate(body.tu_ngay) : bg.tu_ngay;
  const den = body.den_ngay !== undefined ? toIsoDate(body.den_ngay) || null : bg.den_ngay;
  if (!tu) throw httpError(400, "Chọn ngày bắt đầu áp dụng");
  if (!laCuoi && (tu !== bg.tu_ngay || den !== bg.den_ngay)) {
    throw httpError(400, "Chỉ sửa được thời gian áp dụng của bảng giá mới nhất");
  }
  if (truoc && tu <= truoc.tu_ngay) throw httpError(400, `Ngày bắt đầu phải sau ${ngayVn(truoc.tu_ngay)} (ngày bắt đầu của bảng giá trước)`);
  if (den && den < tu) throw httpError(400, `Ngày kết thúc phải từ ${ngayVn(tu)} trở đi`);
  const ct = docGiaBody(body, loai, bg.chi_tiet);
  const ghiChu = body.ghi_chu !== undefined ? String(body.ghi_chu || "").trim().slice(0, 500) || null : bg.ghi_chu;
  const thayDoi = soSanhBangGia(bg, { ...bg, tu_ngay: tu, den_ngay: den, chi_tiet: ct, ghi_chu: ghiChu });
  if (!thayDoi.length) return danhSachBangGia({ loai, dau_moi: dm });
  await trongGiaoDich(async (tx) => {
    await luuCotBangGia(tx, bg.id, ct, loai, { tu, den, ghiChu, nguoi });
    await ghiLichSuGia(tx, {
      bangGiaId: bg.id, loai, dauMoi: dm, hanhDong: "sua", nguoi,
      noiDung: `Sửa bảng giá ${tenBoGia(loai, dm)} ${thoiGianBg(bg)}: ${thayDoi.join("; ")}`,
    });
    // đổi ngày bắt đầu -> biểu giá trước kết thúc ngay trước đó
    if (truoc && tu !== bg.tu_ngay) await datNgayKetThuc(tx, truoc, congNgay(tu, -1), nguoi, "Đổi ngày kết thúc theo bảng giá kế tiếp");
  });
  return danhSachBangGia({ loai, dau_moi: dm });
}

/** Xoá biểu giá mới nhất (nhập nhầm) -> biểu giá trước áp dụng tiếp, chưa có thời hạn */
async function xoaBangGia(id, nguoi = null) {
  await ensureTables();
  const pool = await connectSQL();
  const all = await docBangGia(pool);
  const goc = all.find((b) => b.id === Number(id));
  if (!goc) throw httpError(404, "Không tìm thấy bảng giá");
  const { loai } = goc;
  const dm = goc.dau_moi || null;
  const list = all.filter((b) => b.loai === loai && cungBo(dm)(b));
  const i = list.findIndex((b) => b.id === Number(id));
  if (i !== list.length - 1) throw httpError(400, "Chỉ xoá được bảng giá mới nhất");
  // bảng giá chung phải còn ít nhất 1; CTV xoá hết = quay về bảng giá chung
  if (list.length === 1 && !dm) throw httpError(400, `Phải còn ít nhất 1 bảng giá ${LOAI_GIA[loai]}`);
  const bg = list[i];
  const truoc = list[i - 1];
  await trongGiaoDich(async (tx) => {
    await new mssql.Request(tx).input("id", mssql.Int, bg.id).query(`DELETE FROM ${BANG_GIA_TABLE} WHERE id = @id`);
    await ghiLichSuGia(tx, {
      bangGiaId: bg.id, loai, dauMoi: dm, hanhDong: "xoa", nguoi,
      noiDung: `Xoá bảng giá ${tenBoGia(loai, dm)} ${thoiGianBg(bg)}. ${moTaBangGia(bg)}`,
    });
    if (!truoc) return; // CTV xoá bảng giá cuối cùng -> học viên của CTV tính theo bảng giá chung
    await new mssql.Request(tx).input("id", mssql.Int, truoc.id).input("ng", mssql.NVarChar(255), nguoi)
      .query(`UPDATE ${BANG_GIA_TABLE} SET den_ngay = NULL, nguoi_sua = @ng, updated_at = GETDATE() WHERE id = @id`);
    await ghiLichSuGia(tx, {
      bangGiaId: truoc.id, loai, dauMoi: dm, hanhDong: "ket_thuc", nguoi,
      noiDung: `Áp dụng tiếp sau khi xoá bảng giá mới nhất: bảng giá ${thoiGianBg(truoc)} ⇒ ${thoiGianBg({ ...truoc, den_ngay: null })}`,
    });
  });
  return danhSachBangGia({ loai, dau_moi: dm });
}

function extractSpreadsheet(value) {
  const s = String(value || "").trim();
  const id = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/)?.[1] || s;
  const gid = s.match(/[#&?]gid=(\d+)/)?.[1] || null;
  return { id, gid };
}

async function saveCauHinh(body = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const data = { ...body };
  for (const sau of ["", "_oto"]) {
    if (data[`spreadsheet_id${sau}`] === undefined) continue;
    const { id, gid } = extractSpreadsheet(data[`spreadsheet_id${sau}`]);
    data[`spreadsheet_id${sau}`] = id;
    if (gid && !data[`gid${sau}`]) data[`gid${sau}`] = gid;
  }
  for (const k of CFG_KEYS) {
    if (data[k] === undefined) continue;
    await pool
      .request()
      .input("k", mssql.VarChar(100), k)
      .input("v", mssql.NVarChar(mssql.MAX), String(data[k] ?? "").trim())
      .query(`MERGE ${CFG_TABLE} AS t USING (SELECT @k AS khoa) AS s ON t.khoa = s.khoa
              WHEN MATCHED THEN UPDATE SET gia_tri = @v, updated_at = GETDATE()
              WHEN NOT MATCHED THEN INSERT (khoa, gia_tri) VALUES (@k, @v);`);
  }
  return getCauHinh();
}

// ─── Đồng bộ dữ liệu HV tự khai (Google Sheet / Excel export) ─────────────
function findCol(header, tests) {
  return header.findIndex((c) => tests.some((t) => (typeof t === "string" ? c.includes(t) : t.test(c))));
}

/** "Hạng B" / "b2" / "Hạng C1." -> "B" / "B2" / "C1"; "Không", "Chưa có"... -> undefined */
function docHangGplx(v) {
  const h = String(v || "").normalize("NFC").replace(/hạng|gplx/gi, "").replace(/[\s.]/g, "").toUpperCase();
  return /^[A-F][A-Z0-9]{0,3}$/.test(h) ? h : undefined;
}

/**
 * Lựa chọn "Lựa chọn loại hình học" trên form -> loại hình của hệ thống.
 * Form ô tô: "Hạng B01" = B1 số tự động, "Hạng B" = B2 số sàn, "Hạng C1" = C1 tải. Mô tô giữ nguyên.
 */
function chuanLoaiHinhForm(v) {
  const t = String(v || "").normalize("NFC").trim();
  if (!t || GIA_KEY[t]) return t;
  const g = t.toUpperCase().replace(/HẠNG|\s|\./g, "");
  if (/^B0?1$/.test(g) || /số tự động/i.test(t)) return "Hạng B1 - Ô tô số tự động";
  if (/^B2?$/.test(g) || /số sàn/i.test(t)) return "Hạng B2 - Ô tô số sàn";
  if (/^C1$/.test(g) || /ô tô tải/i.test(t)) return "Hạng C1 - Ô tô tải";
  return t;
}

function parseSheetRows(rawData) {
  if (!rawData?.length) return [];
  const headerIndex = Parser.findHeaderRow(rawData);
  // NFC: Google Sheet có thể trả chữ tiếng Việt dạng tổ hợp (NFD) -> so khớp tiêu đề bị trượt
  const header = (rawData[headerIndex] || []).map((v) => String(v || "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase());
  const idx = {
    thoiGian: findCol(header, ["dấu thời gian", "timestamp", "thời gian"]),
    maPhieu: findCol(header, ["mã phiếu"]),
    hoTen: findCol(header, ["họ và tên", "họ tên", "tên học viên"]),
    ngaySinh: findCol(header, ["ngày sinh", "năm sinh"]),
    gioiTinh: findCol(header, ["giới tính"]),
    cccd: findCol(header, [/^(?!.*(ngày|nơi)).*(cccd|cmt|căn cước|cmnd)/]),
    ngayCap: findCol(header, ["ngày cấp"]),
    noiCap: findCol(header, ["nơi cấp"]),
    dienThoai: findCol(header, ["điện thoại", "sđt", "sdt"]),
    email: findCol(header, ["email"]),
    diaChi: findCol(header, [/^địa chỉ$/, "thường trú", /^địa chỉ(?!.*email)/]),
    noiO: findCol(header, ["nơi ở", "chỗ ở", "tạm trú"]),
    // vd cột "Tên giáo viên giới thiệu/hướng dẫn"
    dauMoi: findCol(header, ["đầu mối", "người tuyển sinh", "giới thiệu", "giáo viên hướng dẫn"]),
    hang: findCol(header, ["loại hình học", "hạng xe", "hạng"]),
    khamSucKhoe: findCol(header, ["khám sức kho"]),
    ghiChu: findCol(header, [/^ghi chú$/]),
    tongThu: findCol(header, ["tổng thu", "phải thu", "số tiền"]),
    diaDiem: findCol(header, ["địa điểm", "cơ sở"]),
    // GPLX ô tô đã có: "Hạng GPLX" | "Đã có GPLX số" | "Cấp ngày" (cột cấp ngày nằm sau cột số GPLX, khác "Ngày cấp" CCCD)
    gplxHang: findCol(header, ["hạng gplx", "hạng giấy phép"]),
    gplxSo: findCol(header, ["gplx số", "số gplx", "giấy phép lái xe số"]),
  };
  idx.gplxNgayCap = idx.gplxSo === -1 ? -1 : header.findIndex((c, i) => i > idx.gplxSo && /cấp ngày|ngày cấp/.test(c));
  if (idx.hoTen === -1) return [];

  const cell = (row, i) => (i === -1 || row[i] === undefined || row[i] === null ? "" : String(row[i]).trim());
  return rawData
    .slice(headerIndex + 1)
    .map((row) => {
      const hoTen = cell(row, idx.hoTen);
      if (!hoTen || /họ (và )?tên/i.test(hoTen) || hoTen.includes(";")) return null;
      const ngaySinhRaw = row[idx.ngaySinh];
      const loaiHinh = chuanLoaiHinhForm(cell(row, idx.hang));
      const ksk = cell(row, idx.khamSucKhoe);
      const ghiChu = cell(row, idx.ghiChu);
      const tongThu = cell(row, idx.tongThu);
      return {
        thoi_gian_khai: toSqlDateTime(cell(row, idx.thoiGian)),
        nguon_ref: Parser.parseMaPhieu(cell(row, idx.maPhieu)) || null,
        ho_ten: hoTen,
        ngay_sinh: idx.ngaySinh === -1 ? undefined : toIsoDate(Parser.parseStringDate(ngaySinhRaw)),
        gioi_tinh: cell(row, idx.gioiTinh) || undefined,
        cccd: cell(row, idx.cccd) || undefined,
        ngay_cap_cccd: idx.ngayCap === -1 ? undefined : toIsoDate(Parser.parseStringDate(row[idx.ngayCap])),
        noi_cap: cell(row, idx.noiCap) || undefined,
        dien_thoai: cell(row, idx.dienThoai) || undefined,
        email: cell(row, idx.email) || undefined,
        dia_chi: cell(row, idx.diaChi) || undefined,
        noi_o_hien_tai: cell(row, idx.noiO) || undefined,
        dau_moi: cell(row, idx.dauMoi) || undefined,
        hang: loaiHinh || undefined,
        loai_hinh: loaiHinh || undefined,
        kham_suc_khoe: ksk || undefined,
        tong_thu: tongThu || undefined,
        ghi_chu: ghiChu || undefined,
        dia_diem_hoc: cell(row, idx.diaDiem) || undefined,
        gplx_hang: docHangGplx(cell(row, idx.gplxHang)),
        gplx_so: cell(row, idx.gplxSo).replace(/\s+/g, "").slice(0, 20) || undefined,
        gplx_ngay_cap: idx.gplxNgayCap === -1 || !cell(row, idx.gplxNgayCap) ? undefined : toIsoDate(Parser.parseStringDate(row[idx.gplxNgayCap])) || undefined,
      };
    })
    .filter(Boolean);
}

async function importRows(rows, { tuNgay = null, nguoi = null, oto = false } = {}) {
  await ensureTables();
  const pool = await connectSQL();
  const cfg = await getCauHinh();
  const from = tuNgay ? toIsoDate(tuNgay) : null;
  const result = { tong_dong: rows.length, them_moi: 0, bo_sung: 0, bo_qua_cu: 0, bo_qua_trung: 0, bo_qua_da_xoa: 0, trung_cccd: 0, loi: [] };

  for (const row of rows) {
    // Chỉ lấy hồ sơ khai từ ngày được chọn trở đi (sheet chứa cả dữ liệu cũ)
    if (from && (!row.thoi_gian_khai || row.thoi_gian_khai.slice(0, 10) < from)) {
      result.bo_qua_cu++;
      continue;
    }
    try {
      const { thoi_gian_khai, nguon_ref, ...fields } = row;
      const data = cleanPayload(fields);
      if (!data.hang) {
        // form ô tô bỏ trống loại hình -> mặc định B2 (số sàn); mô tô -> A1
        data.hang = oto ? "B2" : "A1";
        if (oto && !data.loai_hinh) data.loai_hinh = "Hạng B2 - Ô tô số sàn";
      }
      if (!data.khoa_hoc) data.khoa_hoc = khoaHocMacDinh(data.hang);
      if (!data.dia_diem_hoc && cfg.dia_diem_hoc_mac_dinh) data.dia_diem_hoc = cfg.dia_diem_hoc_mac_dinh;
      // Đầu mối HV khai trên form: có tên -> LK (giáo viên liên kết), không -> TT (trung tâm)
      const coDauMoi = !!data.dau_moi && data.dau_moi !== DAU_MOI_MAC_DINH;
      if (!data.loai_dau_moi) data.loai_dau_moi = coDauMoi ? "LK" : "TT";
      if (coDauMoi && !data.dau_moi_khai) data.dau_moi_khai = data.dau_moi;

      // Cùng 1 lượt khai (đã nhập trước đó) = cùng mã phiếu trên sheet; hoặc hồ sơ cùng CCCD được tạo SAU lúc HV khai
      // (NV đã tiếp nhận chính lượt đăng ký này) -> chỉ điền các trường còn trống, không tạo mới
      let existing = null;
      if (nguon_ref) {
        const r = await pool.request().input("ref", mssql.NVarChar(100), nguon_ref)
          .query(`SELECT TOP 1 id, trang_thai FROM ${TS_TABLE} WHERE nguon = 'google_sheet' AND nguon_ref = @ref ORDER BY id DESC`);
        existing = r.recordset[0] || null;
      }
      if (!existing && data.cccd) {
        const r = await pool.request().input("cccd", mssql.VarChar(20), data.cccd).input("tgk", mssql.VarChar(19), thoi_gian_khai || null)
          .query(`SELECT TOP 1 id, trang_thai FROM ${TS_TABLE}
                  WHERE cccd = @cccd AND (@tgk IS NULL OR created_at >= CONVERT(datetime, @tgk, 120)) ORDER BY id DESC`);
        existing = r.recordset[0] || null;
      }
      if (existing) {
        let suaDauMoi = false;
        // Lần nhập trước không đọc được cột đầu mối -> hồ sơ đang mang đầu mối mặc định "TT": sửa theo tên HV đã khai
        if (data.dau_moi && data.dau_moi !== DAU_MOI_MAC_DINH) {
          const sua = await pool.request().input("id", mssql.Int, existing.id).input("dm", mssql.NVarChar(255), data.dau_moi)
            .query(`UPDATE ${TS_TABLE} SET dau_moi = @dm, updated_at = GETDATE()
                    WHERE id = @id AND (dau_moi IS NULL OR LTRIM(RTRIM(dau_moi)) IN ('', N'${DAU_MOI_MAC_DINH}'))`);
          if (sua.rowsAffected[0]) {
            await ghiNhoDauMoi(pool, data.dau_moi);
            suaDauMoi = true;
          }
        }
        if (existing.trang_thai === TRANG_THAI.DA_IN) {
          result[suaDauMoi ? "bo_sung" : "bo_qua_trung"]++;
          continue;
        }
        const before = await getById(existing.id);
        await updateFields(pool, existing.id, data, { onlyEmpty: true });
        const after = await getById(existing.id);
        if (suaDauMoi || before.thieu_truong.length !== after.thieu_truong.length) result.bo_sung++;
        else result.bo_qua_trung++;
        continue;
      }
      // Hồ sơ đã bị NV xoá -> không nhập lại từ sheet (sheet vẫn còn dòng đó)
      if (thoi_gian_khai && (data.cccd || data.ho_ten)) {
        const daXoa = await pool
          .request()
          .input("tgk", mssql.VarChar(19), thoi_gian_khai)
          .input("cccd", mssql.VarChar(20), data.cccd || null)
          .input("ten", mssql.NVarChar(255), data.ho_ten || null)
          .query(`
            SELECT TOP 1 id FROM ${XOA_TABLE}
            WHERE thoi_gian_khai = CONVERT(datetime, @tgk, 120)
              AND ((@cccd IS NOT NULL AND cccd = @cccd) OR (@cccd IS NULL AND ho_ten = @ten))
          `);
        if (daXoa.recordset[0]) {
          result.bo_qua_da_xoa++;
          continue;
        }
      }
      // Lượt đăng ký mới nhưng CCCD đã có hồ sơ khác (vd học lại / học thêm hạng) -> vẫn nhập, gắn cảnh báo trùng
      const trung = await findOpenByCccd(pool, data.cccd, TS_TABLE);
      const id = await insertHoSo(pool, data, {
        nguon: "google_sheet",
        nguonRef: nguon_ref,
        thoiGianKhai: thoi_gian_khai,
        nguoi,
      });
      await addLog(pool, id, "tao_moi", "Đồng bộ từ Google Sheet (HV tự khai)", nguoi);
      result.them_moi++;
      if (trung) {
        const cu = await getById(trung.id);
        await addLog(pool, id, "trung_cccd", `Trùng CCCD ${data.cccd} với hồ sơ ${cu?.ma_ho_so || trung.id} — vẫn nhập, cần kiểm tra`, nguoi);
        result.trung_cccd++;
      }
    } catch (err) {
      result.loi.push(`${row.ho_ten}: ${err.message}`);
    }
  }
  return result;
}

async function fetchPublicCsv(spreadsheetId, gid) {
  const axios = require("axios");
  const XLSX = require("xlsx");
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/export?format=csv${gid ? `&gid=${encodeURIComponent(gid)}` : ""}`;
  const res = await axios.get(url, { responseType: "text", timeout: 30000, maxRedirects: 5, validateStatus: () => true });
  const ct = String(res.headers["content-type"] || "");
  if (res.status !== 200 || !ct.includes("text/csv")) throw new Error(`HTTP ${res.status} (sheet chưa chia sẻ công khai)`);
  const wb = XLSX.read(res.data, { type: "string", raw: true });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "", raw: false });
}

/** Đọc sheet qua Apps Script web app gắn vào sheet (chạy bằng tài khoản Google của người tạo) */
async function fetchAppsScript(url, key, gid) {
  const axios = require("axios");
  const res = await axios.get(url, {
    params: { key: key || "", gid: gid || "" },
    timeout: 30000,
    maxRedirects: 5,
    validateStatus: () => true,
  });
  const data = typeof res.data === "string" ? (() => { try { return JSON.parse(res.data); } catch { return null; } })() : res.data;
  if (res.status !== 200 || !data) throw new Error(`HTTP ${res.status} (web app chưa cho phép "Bất kỳ ai" truy cập?)`);
  if (data.error) throw new Error(data.error);
  if (!Array.isArray(data.values)) throw new Error("Phản hồi không có dữ liệu");
  return data.values;
}

/** Nguồn Google Sheet theo luồng: "" = mô tô, "_oto" = ô tô */
const nguonSheet = (cfg, sau) => ({
  spreadsheet_id: cfg[`spreadsheet_id${sau}`], gid: cfg[`gid${sau}`],
  apps_script_url: cfg[`apps_script_url${sau}`], apps_script_key: cfg[`apps_script_key${sau}`],
});
const coNguon = (n) => !!(n.spreadsheet_id || n.apps_script_url);

/** Đọc dữ liệu 1 sheet: Apps Script -> Google API (tài khoản máy chủ) -> CSV công khai */
async function docSheet(n) {
  let asErr = null;
  if (n.apps_script_url) {
    try {
      return await fetchAppsScript(n.apps_script_url, n.apps_script_key, n.gid);
    } catch (e) {
      asErr = e;
      if (!n.spreadsheet_id) throw new Error(`Không đọc được Google Sheet qua Apps Script: ${e.message}`);
    }
  }
  try {
    return await googleSheetService.fetchRawValues(n.spreadsheet_id, n.gid || null);
  } catch (apiErr) {
    // Tài khoản Google của máy chủ lỗi (vd token hết hạn) -> đọc bản CSV công khai của sheet
    try {
      return await fetchPublicCsv(n.spreadsheet_id, n.gid);
    } catch (csvErr) {
      throw new Error(
        `Không đọc được Google Sheet (${asErr ? `Apps Script: ${asErr.message}; ` : ""}API: ${apiErr.message}; link công khai: ${csvErr.message}). ` +
          "Hãy chia sẻ sheet \"Bất kỳ ai có đường liên kết - Người xem\" hoặc cấp lại quyền Google cho máy chủ.",
      );
    }
  }
}

/** Đồng bộ HV tự khai từ Google Sheet mô tô + Google Sheet ô tô (nguồn nào đã cấu hình) */
async function dongBoGoogleSheet({ tu_ngay } = {}, nguoi = null) {
  const cfg = await getCauHinh();
  const ds = [
    { luong: "moto", ten: "Mô tô", n: nguonSheet(cfg, ""), oto: false },
    { luong: "oto", ten: "Ô tô", n: nguonSheet(cfg, "_oto"), oto: true },
  ].filter((x) => coNguon(x.n));
  if (!ds.length) throw httpError(400, "Chưa cấu hình Google Sheet nhận dữ liệu HV khai báo (mục Cấu hình)");

  const tong = { tong_dong: 0, them_moi: 0, bo_sung: 0, bo_qua_cu: 0, bo_qua_trung: 0, bo_qua_da_xoa: 0, trung_cccd: 0, loi: [], nguon: [] };
  for (const x of ds) {
    try {
      const raw = await docSheet(x.n);
      const rows = parseSheetRows(raw);
      // Sheet mới chỉ có dòng tiêu đề (chưa ai khai) -> không phải lỗi
      const coTieuDe = (raw || []).some((r) => (r || []).some((c) => /họ (và )?tên/i.test(String(c || "").normalize("NFC"))));
      if (!rows.length && !coTieuDe) throw new Error("Google Sheet không có dữ liệu hoặc không tìm thấy cột Họ và tên");
      const r = await importRows(rows, { tuNgay: tu_ngay || todayStr(), nguoi, oto: x.oto });
      for (const k of ["tong_dong", "them_moi", "bo_sung", "bo_qua_cu", "bo_qua_trung", "bo_qua_da_xoa", "trung_cccd"]) tong[k] += r[k] || 0;
      tong.loi.push(...r.loi.map((e) => `[${x.ten}] ${e}`));
      tong.nguon.push({ luong: x.luong, ten: x.ten, ok: true, them_moi: r.them_moi, bo_sung: r.bo_sung, tong_dong: r.tong_dong });
    } catch (e) {
      tong.nguon.push({ luong: x.luong, ten: x.ten, ok: false, loi: e.message });
    }
  }
  // Mọi nguồn đều lỗi -> báo lỗi như trước
  if (tong.nguon.every((x) => !x.ok)) throw httpError(400, tong.nguon.map((x) => `${x.ten}: ${x.loi}`).join(" | "));
  return tong;
}

let _autoRunning = false;
async function dongBoTuDong() {
  if (_autoRunning) return null;
  _autoRunning = true;
  try {
    const cfg = await getCauHinh();
    if (!coNguon(nguonSheet(cfg, "")) && !coNguon(nguonSheet(cfg, "_oto"))) return null;
    const result = await dongBoGoogleSheet({ tu_ngay: todayStr(-7) }, "Tự động");
    for (const x of result.nguon.filter((n) => !n.ok)) console.error(`[tiepSinh] Đồng bộ form ${x.ten} lỗi:`, x.loi);
    if (result.them_moi || result.bo_sung) {
      console.log(`[tiepSinh] Đồng bộ form: +${result.them_moi} mới, ${result.bo_sung} bổ sung`);
    }
    return result;
  } catch (err) {
    console.error("[tiepSinh] Đồng bộ tự động lỗi:", err.message);
    return null;
  } finally {
    _autoRunning = false;
  }
}

async function importExcel(buffer, { tu_ngay } = {}, nguoi = null) {
  const XLSX = require("xlsx");
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: false });
  let rows = [];
  for (const name of wb.SheetNames) {
    const raw = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "", blankrows: false, raw: false });
    rows = rows.concat(parseSheetRows(raw));
  }
  if (!rows.length) throw httpError(400, "File không có dữ liệu hợp lệ (thiếu cột Họ và tên)");
  return importRows(rows, { tuNgay: tu_ngay || null, nguoi });
}

module.exports = {
  TRANG_THAI,
  suaHocVienCtv,
  xoaHocVienCtv,
  list,
  thongKe,
  demCanXuLy,
  getDetail,
  create,
  update,
  capNhatAnh,
  anHangDoi,
  duyet,
  traBoSung,
  moLai,
  danhDauIn,
  remove,
  chuyenHocPhi,
  chuyenHang,
  lichSuChuyenHang,
  anhChuyenHang,
  chuyenPhiKham,
  boHoc,
  danhSachDauMoi,
  danhSachDaXoa,
  danhSachNopKeToan,
  nopKeToan,
  xoaDauMoi,
  getCauHinh,
  saveCauHinh,
  danhSachBangGia,
  lichSuBangGia,
  themBangGia,
  suaBangGia,
  xoaBangGia,
  dongBoGoogleSheet,
  dongBoTuDong,
  importExcel,
  _test: { parseSheetRows, toIsoDate, toSqlDateTime },
  // dùng chung cho màn kế toán (thu phí hồ sơ tiếp sinh)
  _internal: { KHOAN_TS_OTO, locLoaiTs, congTien, tenHs, vnd, parseSheetRows, docSheet, nguonSheet, ensureTables, TABLE, TS_TABLE, DT_TABLE, LOG_TABLE, NOP_KT_TABLE, CHUYEN_HANG_TABLE, NOP_KT_COLUMNS, httpError, trongGiaoDich, tinhPhaiThu, rowNopKt, getCauHinh, getById, toIsoDate, KHOAN_THU, TEN_KHOAN },
};
