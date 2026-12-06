const connectSQL = require("../configs/sql");
const mssql = require("mssql");
const { parsePagination, formatPagination } = require("../helpers/pagination.helper");

const createTableIfNotExists = async () => {
    const pool = await connectSQL();
    const query = `
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ds_nhan_gplx')
      BEGIN
        CREATE TABLE ds_nhan_gplx (
          id INT IDENTITY(1,1) PRIMARY KEY,
          ho_ten NVARCHAR(255) NOT NULL,
          ngay_sinh NVARCHAR(100),
          so_gplx NVARCHAR(100),
          dia_chi NVARCHAR(MAX),
          da_nhan BIT DEFAULT 0,
          ngay_nhan NVARCHAR(100),
          nguoi_nhan NVARCHAR(255),
          ky_nhan NVARCHAR(100),
          ghi_chu NVARCHAR(MAX),
          ngay_thi NVARCHAR(100),
          created_at DATETIME DEFAULT GETDATE(),
          updated_at DATETIME DEFAULT GETDATE()
        )
      END
      ELSE
      BEGIN
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('ds_nhan_gplx') AND name = 'ngay_thi')
        BEGIN
          ALTER TABLE ds_nhan_gplx ADD ngay_thi NVARCHAR(100);
        END
      END

      IF COL_LENGTH('ds_nhan_gplx', 'dia_chi_sua_tay') IS NULL
        ALTER TABLE ds_nhan_gplx ADD dia_chi_sua_tay BIT NOT NULL DEFAULT 0;

      IF NOT EXISTS (
        SELECT * FROM sys.columns 
        WHERE object_id = OBJECT_ID('ds_nhan_gplx') AND name = 'ho_ten_clean'
      )
      BEGIN
        ALTER TABLE ds_nhan_gplx ADD ho_ten_clean AS REPLACE(ho_ten, ' ', '') PERSISTED;
      END

      IF NOT EXISTS (
        SELECT * FROM sys.indexes 
        WHERE object_id = OBJECT_ID('ds_nhan_gplx') AND name = 'IX_ds_nhan_gplx_ho_ten_clean'
      )
      BEGIN
        CREATE NONCLUSTERED INDEX IX_ds_nhan_gplx_ho_ten_clean 
        ON ds_nhan_gplx (ho_ten_clean);
      END
    `;
    await pool.request().query(query);
};

const searchDsNhanGplxSql = async (filters = {}, rawPage, rawLimit) => {
    await createTableIfNotExists(); // Tự động tạo bảng nếu chưa có
    const pool = await connectSQL();
    const req = pool.request();
    const { page, limit, offset } = parsePagination(rawPage, rawLimit);

    let conditions = [];

    if (filters.search && filters.search.trim() !== "") {
        const trimmed = filters.search.trim();
        req.input('searchUnicode', mssql.NVarChar, `%${trimmed}%`);
        conditions.push("(g.ho_ten LIKE @searchUnicode OR g.so_gplx LIKE @searchUnicode OR g.dia_chi LIKE @searchUnicode)");
    }

    const hoTen = filters.ho_ten || filters.ten_hoc_vien || filters.hoTen;
    if (hoTen && hoTen.trim() !== "") {
        const trimmed = hoTen.trim();
        req.input('hoTenFilter', mssql.NVarChar, `%${trimmed}%`);
        conditions.push("g.ho_ten LIKE @hoTenFilter");
    }

    const daNhan = filters.da_nhan !== undefined ? filters.da_nhan : filters.daNhan;
    if (daNhan !== undefined && daNhan !== null && daNhan !== "none" && daNhan !== "") {
        req.input('daNhan', mssql.Bit, (daNhan === 'true' || daNhan === true || daNhan === 1) ? 1 : 0);
        conditions.push("g.da_nhan = @daNhan");
    }

    const ngayThi = filters.ngay_thi || filters.ngayThi;
    if (ngayThi && ngayThi.trim() !== "") {
        const trimmed = ngayThi.trim();
        req.input('ngayThiFilter', mssql.NVarChar, trimmed);
        conditions.push("g.ngay_thi = @ngayThiFilter");
    }

    const giaoVien = filters.giao_vien || filters.ten_giao_vien || filters.nguoi_tuyen_sinh || filters.giaoVien || filters.tenGiaoVien;
    if (giaoVien && giaoVien.trim() !== "") {
        const trimmed = giaoVien.trim();
        req.input('giaoVienFilter', mssql.NVarChar, `%${trimmed}%`);
        conditions.push("gs.nguoi_tuyen_sinh LIKE @giaoVienFilter");
    }

    let whereClause = conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : "";

    const startRow = offset + 1;
    const endRow = offset + limit;

    req.input('start_row', mssql.Int, startRow)
        .input('end_row', mssql.Int, endRow);

    const tenExpression = `CASE WHEN CHARINDEX(' ', LTRIM(RTRIM(ho_ten))) > 0 THEN RIGHT(LTRIM(RTRIM(ho_ten)), CHARINDEX(' ', REVERSE(LTRIM(RTRIM(ho_ten)))) - 1) ELSE LTRIM(RTRIM(ho_ten)) END`;
    const isDauMoiSort = filters.dau_moi === true || filters.dau_moi === "true";
    const sortOrder = isDauMoiSort ? `dau_moi ASC, ${tenExpression} ASC, ho_ten ASC` : `${tenExpression} ASC, ho_ten ASC`;

    const queryStr = `
        ;WITH BaseData AS (
            SELECT 
                g.id,
                g.ho_ten,
                g.ngay_sinh,
                g.so_gplx,
                g.da_nhan,
                g.ngay_nhan,
                g.nguoi_nhan,
                g.ky_nhan,
                g.ghi_chu,
                g.ngay_thi,
                g.created_at,
                g.updated_at,
                CASE WHEN g.dia_chi_sua_tay = 1 THEN g.dia_chi ELSE COALESCE(NULLIF(gs.dia_chi, ''), g.dia_chi) END AS dia_chi,
                gs.nguoi_tuyen_sinh AS dau_moi
            FROM ds_nhan_gplx g WITH (NOLOCK)
            OUTER APPLY (
                SELECT TOP 1 gs_inner.nguoi_tuyen_sinh, gs_inner.dia_chi
                FROM google_sheet_data gs_inner WITH (NOLOCK)
                WHERE gs_inner.ten_hoc_vien_clean = g.ho_ten_clean 
                  AND (
                    -- Standard Date match
                    COALESCE(TRY_CONVERT(DATE, gs_inner.ngay_sinh, 103), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 120), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 105), TRY_CAST(gs_inner.ngay_sinh AS DATE))
                    =
                    COALESCE(TRY_CONVERT(DATE, g.ngay_sinh, 103), TRY_CONVERT(DATE, g.ngay_sinh, 120), TRY_CONVERT(DATE, g.ngay_sinh, 105), TRY_CAST(g.ngay_sinh AS DATE))
                    
                    -- Swapped Day & Month match
                    OR (
                      DAY(COALESCE(TRY_CONVERT(DATE, gs_inner.ngay_sinh, 103), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 120), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 105), TRY_CAST(gs_inner.ngay_sinh AS DATE)))
                      =
                      MONTH(COALESCE(TRY_CONVERT(DATE, g.ngay_sinh, 103), TRY_CONVERT(DATE, g.ngay_sinh, 120), TRY_CONVERT(DATE, g.ngay_sinh, 105), TRY_CAST(g.ngay_sinh AS DATE)))
                      AND
                      MONTH(COALESCE(TRY_CONVERT(DATE, gs_inner.ngay_sinh, 103), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 120), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 105), TRY_CAST(gs_inner.ngay_sinh AS DATE)))
                      =
                      DAY(COALESCE(TRY_CONVERT(DATE, g.ngay_sinh, 103), TRY_CONVERT(DATE, g.ngay_sinh, 120), TRY_CONVERT(DATE, g.ngay_sinh, 105), TRY_CAST(g.ngay_sinh AS DATE)))
                      AND
                      YEAR(COALESCE(TRY_CONVERT(DATE, gs_inner.ngay_sinh, 103), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 120), TRY_CONVERT(DATE, gs_inner.ngay_sinh, 105), TRY_CAST(gs_inner.ngay_sinh AS DATE)))
                      =
                      YEAR(COALESCE(TRY_CONVERT(DATE, g.ngay_sinh, 103), TRY_CONVERT(DATE, g.ngay_sinh, 120), TRY_CONVERT(DATE, g.ngay_sinh, 105), TRY_CAST(g.ngay_sinh AS DATE)))
                    )

                    OR (REPLACE(gs_inner.ngay_sinh, ' ', '') = REPLACE(g.ngay_sinh, ' ', ''))
                    OR (gs_inner.ngay_sinh IS NULL AND g.ngay_sinh IS NULL)
                  )
            ) gs
            ${whereClause}
        ),
        OrderedData AS (
            SELECT 
                *,
                ROW_NUMBER() OVER (ORDER BY ${sortOrder}) AS row_num,
                COUNT(*) OVER() AS total_count
            FROM BaseData
        )
        SELECT *
        FROM OrderedData
        WHERE row_num BETWEEN @start_row AND @end_row
        ORDER BY ${sortOrder};
    `;

    const result = await req.query(queryStr);
    const recordset = result.recordset;
    const total = recordset[0]?.total_count ?? 0;

    return {
        data: recordset,
        pagination: formatPagination(total, page, limit),
    };
};

const findExistingRecord = async (pool, ho_ten, ngay_sinh, so_gplx) => {
    const req = pool.request();
    req.input('ho_ten', mssql.NVarChar, ho_ten);
    req.input('ngay_sinh', mssql.NVarChar, ngay_sinh || null);
    req.input('so_gplx', mssql.NVarChar, so_gplx || null);

    let query = "SELECT * FROM ds_nhan_gplx WHERE 1=0"; // fallback
    if (so_gplx) {
        query = "SELECT * FROM ds_nhan_gplx WHERE so_gplx = @so_gplx";
    } else if (ho_ten) {
        query = `
            SELECT * FROM ds_nhan_gplx 
            WHERE LOWER(LTRIM(RTRIM(ho_ten))) = LOWER(LTRIM(RTRIM(@ho_ten))) 
              AND (LOWER(LTRIM(RTRIM(ngay_sinh))) = LOWER(LTRIM(RTRIM(@ngay_sinh))) OR (ngay_sinh IS NULL AND @ngay_sinh IS NULL))
        `;
    }
    const result = await req.query(query);
    return result.recordset[0] || null;
};

const insertRecord = async (pool, record) => {
    const req = pool.request();
    req.input('ho_ten', mssql.NVarChar, record.ho_ten)
        .input('ngay_sinh', mssql.NVarChar, record.ngay_sinh || null)
        .input('so_gplx', mssql.NVarChar, record.so_gplx || null)
        .input('dia_chi', mssql.NVarChar, record.dia_chi || null)
        .input('da_nhan', mssql.Bit, record.da_nhan ? 1 : 0)
        .input('ngay_nhan', mssql.NVarChar, record.ngay_nhan || null)
        .input('nguoi_nhan', mssql.NVarChar, record.nguoi_nhan || null)
        .input('ky_nhan', mssql.NVarChar, record.ky_nhan || null)
        .input('ghi_chu', mssql.NVarChar, record.ghi_chu || null)
        .input('ngay_thi', mssql.NVarChar, record.ngay_thi || null);

    await req.query(`
        INSERT INTO ds_nhan_gplx (ho_ten, ngay_sinh, so_gplx, dia_chi, da_nhan, ngay_nhan, nguoi_nhan, ky_nhan, ghi_chu, ngay_thi)
        VALUES (@ho_ten, @ngay_sinh, @so_gplx, @dia_chi, @da_nhan, @ngay_nhan, @nguoi_nhan, @ky_nhan, @ghi_chu, @ngay_thi)
    `);
};

const updateRecord = async (pool, id, record) => {
    const req = pool.request();
    req.input('id', mssql.Int, id)
        .input('ho_ten', mssql.NVarChar, record.ho_ten)
        .input('ngay_sinh', mssql.NVarChar, record.ngay_sinh || null)
        .input('so_gplx', mssql.NVarChar, record.so_gplx || null)
        .input('dia_chi', mssql.NVarChar, record.dia_chi || null)
        .input('da_nhan', mssql.Bit, record.da_nhan ? 1 : 0)
        .input('ghi_chu', mssql.NVarChar, record.ghi_chu || null)
        .input('ngay_thi', mssql.NVarChar, record.ngay_thi || null);

    await req.query(`
        UPDATE ds_nhan_gplx
        SET ho_ten = @ho_ten,
            ngay_sinh = @ngay_sinh,
            so_gplx = CASE WHEN @so_gplx IS NOT NULL AND @so_gplx <> '' THEN @so_gplx ELSE so_gplx END,
            dia_chi = CASE WHEN @dia_chi IS NOT NULL AND @dia_chi <> '' THEN @dia_chi ELSE dia_chi END,
            da_nhan = CASE WHEN da_nhan = 1 THEN 1 ELSE @da_nhan END,
            ghi_chu = CASE WHEN @ghi_chu IS NOT NULL AND @ghi_chu <> '' THEN @ghi_chu ELSE ghi_chu END,
            ngay_thi = CASE WHEN @ngay_thi IS NOT NULL AND @ngay_thi <> '' THEN @ngay_thi ELSE ngay_thi END,
            updated_at = GETDATE()
        WHERE id = @id
    `);
};

const updateDaNhan = async (ids, status) => {
    await createTableIfNotExists();
    const pool = await connectSQL();
    const req = pool.request();
    req.input('status', mssql.Bit, status ? 1 : 0);

    const placeholders = ids.map((id, index) => {
        req.input(`id_${index}`, mssql.Int, id);
        return `@id_${index}`;
    }).join(', ');

    await req.query(`
        UPDATE ds_nhan_gplx
        SET da_nhan = @status,
            updated_at = GETDATE()
        WHERE id IN (${placeholders})
    `);
};

// ngay_thi là chữ dạng "dd/mm/yyyy" (không phải cột DATE thật) nên phải TRY_CONVERT để sắp
// đúng theo thời gian thay vì sắp theo alphabet (vd "31/12/2025" sẽ đứng trước "01/01/2026" nếu sắp theo chuỗi).
const getDistinctDatesSql = async () => {
    await createTableIfNotExists();
    const pool = await connectSQL();
    const result = await pool.request().query(`
        SELECT DISTINCT ngay_thi
        FROM ds_nhan_gplx WITH (NOLOCK)
        WHERE ngay_thi IS NOT NULL AND ngay_thi <> ''
        ORDER BY TRY_CONVERT(DATE, ngay_thi, 103) DESC, ngay_thi DESC
    `);
    return result.recordset.map(row => row.ngay_thi);
};

// Sửa thông tin 1 bản ghi (địa chỉ sửa tay sẽ ưu tiên hơn địa chỉ lấy từ Google Sheet)
const editRecord = async (id, record) => {
    await createTableIfNotExists();
    const pool = await connectSQL();
    const req = pool.request();
    req.input('id', mssql.Int, id)
        .input('ho_ten', mssql.NVarChar, record.ho_ten)
        .input('ngay_sinh', mssql.NVarChar, record.ngay_sinh || null)
        .input('so_gplx', mssql.NVarChar, record.so_gplx || null)
        .input('dia_chi', mssql.NVarChar, record.dia_chi || null)
        .input('ghi_chu', mssql.NVarChar, record.ghi_chu || null)
        .input('ngay_thi', mssql.NVarChar, record.ngay_thi || null)
        .input('da_nhan', mssql.Bit, record.da_nhan ? 1 : 0);
    const r = await req.query(`
        UPDATE ds_nhan_gplx
        SET ho_ten = @ho_ten, ngay_sinh = @ngay_sinh, so_gplx = @so_gplx, dia_chi = @dia_chi,
            dia_chi_sua_tay = 1, ghi_chu = @ghi_chu, ngay_thi = @ngay_thi, da_nhan = @da_nhan, updated_at = GETDATE()
        WHERE id = @id
    `);
    return r.rowsAffected[0] || 0;
};

const deleteRecords = async (ids) => {
    await createTableIfNotExists();
    const pool = await connectSQL();
    const req = pool.request();
    const placeholders = ids.map((id, index) => {
        req.input(`id_${index}`, mssql.Int, id);
        return `@id_${index}`;
    }).join(', ');
    const r = await req.query(`DELETE FROM ds_nhan_gplx WHERE id IN (${placeholders})`);
    return r.rowsAffected[0] || 0;
};

module.exports = {
    editRecord,
    deleteRecords,
    createTableIfNotExists,
    searchDsNhanGplxSql,
    findExistingRecord,
    insertRecord,
    updateRecord,
    updateDaNhan,
    getDistinctDatesSql,
};
