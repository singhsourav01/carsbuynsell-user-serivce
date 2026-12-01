import { isAdminRequest } from "../constants/listing.constant";
import { ApiResponse, asyncHandler } from "common-microservices-utils";
import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { LISTING_RESPONSES } from "../constants/listing.constant";
import ListingService from "../services/listing.service";
import { CreateListingDTO, ListingQueryDTO, UpdateListingDTO } from "../types/listing.types";

interface AuthRequest extends Request {
    user?: any;
    auth?: any; // express-jwt 7.x uses req.auth
}

class ListingController {
    private listingService: ListingService;

    constructor() {
        this.listingService = new ListingService();
    }

    // Helper to get user_id from either req.auth (express-jwt 7.x) or req.user
    private getUserId = (req: AuthRequest): string => {
        return req.auth?.user_id || req.user?.user_id;
    };

    getAll = asyncHandler(async (req: Request, res: Response) => {
        const query = req.query as ListingQueryDTO;
        const result = await this.listingService.getAll(query, { hideClaimed: true, includeDeleted: isAdminRequest(req) });
        return res
            .status(StatusCodes.OK)
            .json(new ApiResponse(StatusCodes.OK, result, LISTING_RESPONSES.LISTINGS_FETCHED));
    });

    getById = asyncHandler(async (req: Request, res: Response) => {
        const lst_id = String(req.params.id);
        const listing = await this.listingService.getById(lst_id, {
            hideClaimed: true,
            includeDeleted: isAdminRequest(req),
            viewer_id: this.getUserId(req as AuthRequest),
        });
        return res
            .status(StatusCodes.OK)
            .json(new ApiResponse(StatusCodes.OK, listing, LISTING_RESPONSES.LISTING_FETCHED));
    });

    create = asyncHandler(async (req: AuthRequest, res: Response) => {
        const user_id = this.getUserId(req);
        const dto: CreateListingDTO = req.body;
        const listing = await this.listingService.create(user_id, dto);
        return res
            .status(StatusCodes.CREATED)
            .json(new ApiResponse(StatusCodes.CREATED, listing, LISTING_RESPONSES.LISTING_CREATED));
    });

    update = asyncHandler(async (req: AuthRequest, res: Response) => {
        const lst_id = String(req.params.id);
        const user_id = this.getUserId(req);
        const dto: UpdateListingDTO = req.body;
        const listing = await this.listingService.update(lst_id, user_id, dto);
        return res
            .status(StatusCodes.OK)
            .json(new ApiResponse(StatusCodes.OK, listing, LISTING_RESPONSES.LISTING_UPDATED));
    });

    delete = asyncHandler(async (req: AuthRequest, res: Response) => {
        const lst_id = String(req.params.id);
        const user_id = this.getUserId(req);
        await this.listingService.delete(lst_id, user_id);
        return res
            .status(StatusCodes.OK)
            .json(new ApiResponse(StatusCodes.OK, null, LISTING_RESPONSES.LISTING_DELETED));
    });

    getListingByCategoryId = asyncHandler(async (req: Request, res: Response) => {
        const cat_id = String(req.params.id);
        const page = parseInt(req.query.page as string) || 1;
        const take = parseInt(req.query.take as string) || 10;
        const result = await this.listingService.getListingByCategoryId(cat_id, page, take);
        return res
            .status(StatusCodes.OK)
            .json(new ApiResponse(StatusCodes.OK, result, LISTING_RESPONSES.LISTINGS_FETCHED));
    });
}

export default ListingController;
